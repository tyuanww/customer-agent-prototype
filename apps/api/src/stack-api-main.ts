import { parseStackDatabaseGeneration } from './database-pool.js';
import { runApi } from './run-api.js';
import { startStackApi } from './server.js';

void runApi(() => startStackApi(parseStackDatabaseGeneration(process.argv.slice(2))));
