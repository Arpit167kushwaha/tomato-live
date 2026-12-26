import { createAppContext } from './app';
import { loadConfig } from './config';

async function main(): Promise<void> {
  const config = loadConfig();
  const ctx = await createAppContext(config);

  const server = ctx.app.listen(config.port, () => {
    console.log(
      `[tomato-live] listening on http://localhost:${config.port} | docs: /docs | db=${ctx.db.dialect} geo=${ctx.locationStore.mode} queue=${ctx.dispatchQueue.mode} eval=${config.enableEvalHooks}`
    );
  });

  const gracefulShutdown = async (signal: string) => {
    console.log(`[tomato-live] received ${signal}, shutting down gracefully...`);
    server.close(async () => {
      await ctx.shutdown();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };

  process.on('SIGINT', () => void gracefulShutdown('SIGINT'));
  process.on('SIGTERM', () => void gracefulShutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[tomato-live] fatal startup error:', err);
  process.exit(1);
});
