export function maintenanceTargets(directory, subject) {
  const targets = new Map();
  for (const peer of directory) {
    if (peer.dependencies?.includes(subject.service) &&
        peer.subscriptions?.some(s => s.service === subject.service && s.environment === subject.environment)) {
      targets.set(peer.peerId, peer);
    }
  }
  return [...targets.values()];
}
