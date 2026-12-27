import {
  formatApiShutdownFailure,
  formatApiStartupFailure,
  type ApiShutdownSignal,
} from './runtime-config.js';
import type { StartedApi } from './server.js';

export async function runApi(start: () => Promise<StartedApi>): Promise<void> {
  try {
    const started = await start();
    console.info(
      `[api] listening at ${started.address} profile=${started.config.profile} runtime_activated=${String(started.config.runtimeActivated)}`,
    );

    let closing = false;
    const close = (signal: ApiShutdownSignal): void => {
      if (closing) return;
      closing = true;
      void started.close()
        .then(() => {
          console.info(`[api] closed after ${signal}`);
        })
        .catch(() => {
          console.error(formatApiShutdownFailure(signal));
          process.exitCode = 1;
        });
    };
    process.on('SIGINT', () => close('SIGINT'));
    process.on('SIGTERM', () => close('SIGTERM'));
  } catch (error: unknown) {
    console.error(formatApiStartupFailure(error));
    process.exitCode = 1;
  }
}
