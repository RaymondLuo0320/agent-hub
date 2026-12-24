import { pathToFileURL } from 'node:url';

await import(pathToFileURL(process.env.AGENTHUB_HERMES_SMOKE_FIXTURE).href);
