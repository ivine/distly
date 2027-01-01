import { loadConfig } from './config';
import { createServer } from './app';
import { startScheduler } from './scheduler';
import { getSetting } from './db';
import { DEFAULT_MAX_FILE_SIZE, serverMaxRequestBodySize } from './upload-body';

const config = loadConfig();
const { app, db, generatedAdminToken } = createServer({ config });
const maxFileSize = Number(getSetting(db, 'maxFileSize') || DEFAULT_MAX_FILE_SIZE);
startScheduler(db, config.dataDir, { secretKeyEnv: config.secretKeyEnv });
if (generatedAdminToken) {
  console.log('============================================================');
  console.log('Distly 首次启动生成的管理 Token（仅此一次明文展示，请妥善保存）:');
  console.log(generatedAdminToken);
  console.log('============================================================');
}

export default {
  port: config.port,
  maxRequestBodySize: serverMaxRequestBodySize(maxFileSize),
  fetch: app.fetch,
};
