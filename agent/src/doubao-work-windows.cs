// Compiled locally with the Windows .NET Framework compiler. One invocation
// handles one text turn. stdout contains only a status, never UI or chat text.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using Element = System.Windows.Automation.AutomationElement;

static class DoubaoDesktop {
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr window);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr window);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr window, int cmd);
    [DllImport("user32.dll")] static extern uint SendInput(uint count, Input[] events, int size);

    [StructLayout(LayoutKind.Sequential)] struct Input { public uint type; public Data data; }
    // INPUT includes the mouse layout even when sending only keyboard events.
    [StructLayout(LayoutKind.Explicit)] struct Data {
        [FieldOffset(0)] public Key keyboard;
        [FieldOffset(0)] public Mouse mouse;
    }
    [StructLayout(LayoutKind.Sequential)] struct Key {
        public ushort vk, scan;
        public uint flags, time;
        public UIntPtr extra;
    }
    [StructLayout(LayoutKind.Sequential)] struct Mouse {
        public int x, y;
        public uint data, flags, time;
        public UIntPtr extra;
    }

    static Input KeyEvent(ushort vk, ushort scan, uint flags) {
        return new Input { type = 1, data = new Data { keyboard = new Key { vk = vk, scan = scan, flags = flags } } };
    }
    static bool InputBatch(Input[] events) {
        return SendInput((uint)events.Length, events, Marshal.SizeOf(typeof(Input))) == events.Length;
    }
    static bool TypeText(string text) {
        // Unicode keyboard input leaves the user's clipboard alone.
        var events = new List<Input>();
        foreach (char ch in text) {
            if (ch == '\n') {
                // Shift + Return is a line break, never use Return for submission.
                events.Add(KeyEvent(16, 0, 0));
                events.Add(KeyEvent(13, 0, 0));
                events.Add(KeyEvent(13, 0, 2));
                events.Add(KeyEvent(16, 0, 2));
            } else if (ch == ' ') {
                // The Chromium editor drops a space sent as VK_PACKET.
                events.Add(KeyEvent(32, 0, 0));
                events.Add(KeyEvent(32, 0, 2));
            } else {
                events.Add(KeyEvent(0, ch, 4));
                events.Add(KeyEvent(0, ch, 6));
            }
        }
        return InputBatch(events.ToArray());
    }

    static Element Find(Element parent, AutomationProperty property, object value) {
        return parent == null ? null : parent.FindFirst(TreeScope.Descendants, new PropertyCondition(property, value));
    }
    static Element ById(Element parent, string id) {
        return Find(parent, Element.AutomationIdProperty, id);
    }
    static bool Inside(Element child, Element parent) {
        for (var node = child; node != null; node = TreeWalker.RawViewWalker.GetParent(node)) {
            if (node.Equals(parent)) return true;
            if (node.Current.ControlType == ControlType.Document) break;
        }
        return false;
    }
    // Chromium nests the placeholder in non-focusable wrappers. The editable
    // group above them remains stable when the placeholder disappears.
    static Element Editor(Element placeholder, Element input) {
        for (var node = TreeWalker.RawViewWalker.GetParent(placeholder); node != null && !node.Equals(input);
             node = TreeWalker.RawViewWalker.GetParent(node)) {
            if (node.Current.ControlType == ControlType.Document) break;
            if (node.Current.IsKeyboardFocusable && Inside(node, input)) return node;
        }
        return null;
    }

    static Element Document(Element window) {
        return Find(window, Element.ControlTypeProperty, ControlType.Document);
    }
    static string Url(Element doc) {
        if (doc == null) return "";
        string value = doc.GetCurrentPropertyValue(ValuePattern.ValueProperty) as string;
        return (value ?? "").Split('?', '#')[0].TrimEnd('/');
    }
    static Element EmptyField(Element input) {
        if (input == null || ById(input, "flow-end-msg-send") != null) return null;
        var texts = input.FindAll(TreeScope.Descendants, new PropertyCondition(Element.ControlTypeProperty, ControlType.Text));
        foreach (Element item in texts) {
            if (item.Current.Name.StartsWith("发消息或创建任务", StringComparison.Ordinal)) return item;
        }
        return null;
    }
    static string DraftText(Element editor) {
        var parts = new List<string>();
        foreach (Element item in editor.FindAll(TreeScope.Descendants, new PropertyCondition(Element.ControlTypeProperty, ControlType.Text))) {
            parts.Add(item.Current.Name);
        }
        return String.Join("\n", parts).Replace("\r\n", "\n").Trim();
    }
    static bool Wait(Func<bool> check, int timeout) {
        var clock = Stopwatch.StartNew();
        do {
            if (check()) return true;
            Thread.Sleep(100);
        } while (clock.ElapsedMilliseconds < timeout);
        return false;
    }
    static bool Invoke(Element item) {
        object pattern;
        if (item == null || !item.Current.IsEnabled || !item.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) return false;
        ((InvokePattern)pattern).Invoke();
        return true;
    }

    static string Send(string id, string text) {
        IntPtr hwnd = IntPtr.Zero;
        foreach (var p in Process.GetProcessesByName("DoubaoWork")) {
            if (p.MainWindowHandle == IntPtr.Zero) continue;
            if (hwnd != IntPtr.Zero) return "window";
            hwnd = p.MainWindowHandle;
        }
        if (hwnd == IntPtr.Zero) return "window";
        if (IsIconic(hwnd)) ShowWindowAsync(hwnd, 9); // SW_RESTORE
        if (GetForegroundWindow() != hwnd) SetForegroundWindow(hwnd);
        if (!Wait(() => GetForegroundWindow() == hwnd && !IsIconic(hwnd), 1300)) return "window";
        var window = Element.FromHandle(hwnd);
        const string InputId = "input-engine-container";
        const string SendId = "flow-end-msg-send";
        string target = "chrome://doubaowork-chat/chat/" + id;
        // Chromium may populate its accessibility tree asynchronously.
        if (!Wait(() => ById(Document(window), InputId) != null, 2000)) return "editor";
        var doc = Document(window);
        if (EmptyField(ById(doc, InputId)) == null) return "draft";
        if (Url(doc) != target) {
            var link = ById(doc, "conversation_" + id);
            if (link == null || link.Current.ControlType != ControlType.Hyperlink ||
                GetForegroundWindow() != hwnd || !Invoke(link)) return "target";
            if (!Wait(() => Url(Document(window)) == target, 2500)) return "target";
            Thread.Sleep(350); // Let the new conversation restore its own draft.
        }
        doc = Document(window);
        if (GetForegroundWindow() != hwnd || Url(doc) != target) return "target";
        var input = ById(doc, InputId);
        var placeholder = EmptyField(input);
        if (placeholder == null) return "draft";
        var editor = Editor(placeholder, input);
        if (editor == null) return "editor";
        try { editor.SetFocus(); } catch (InvalidOperationException) { return "editor"; }
        if (!Wait(() => Inside(Element.FocusedElement, editor), 700)) return "editor";
        if (!Inside(editor, doc) || !Inside(Element.FocusedElement, editor) ||
            EmptyField(input) == null || !Inside(editor, input) || Url(Document(window)) != target ||
            GetForegroundWindow() != hwnd) return "changed";
        if (!TypeText(text)) return "changed";
        if (!Wait(() => ById(input, SendId) != null && DraftText(editor) == text, 3000)) return "changed";
        var send = ById(input, SendId);
        if (!Inside(editor, input) || !Inside(send, input) || DraftText(editor) != text ||
            Url(Document(window)) != target || GetForegroundWindow() != hwnd) return "changed";
        return Invoke(send) ? "clicked" : "changed";
    }
    [MTAThread]
    static void Main() {
        var reader = new System.IO.StreamReader(Console.OpenStandardInput(), Encoding.UTF8);
        string id = reader.ReadLine();
        string text = reader.ReadToEnd();
        try {
            Console.Write(Send(id, text));
        } catch (ElementNotAvailableException) {
            Console.Write("changed");
        } catch {
            Console.Write("unknown");
        }
    }
}
