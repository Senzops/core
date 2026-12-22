// The queue consumers of the worker, without its cron jobs.
import path from 'path';

const load = (file: string) => require(path.join(process.cwd(), file));

load('node_modules/mongoose').connect(process.env.MONGO_URI!).then(() => {
  load('src/worker/processors').startQueueWorkers();
  process.stdout.write('CONTRACT consumers ready\n');
});
