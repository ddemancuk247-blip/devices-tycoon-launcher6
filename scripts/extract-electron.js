const extract = require('extract-zip');
const fs = require('fs');
const path = require('path');

const zip = path.join(
  process.env.LOCALAPPDATA,
  'electron',
  'Cache',
  '073c10f139c87e3badb3ab4fec283ab33ea3ccf18b5cb8ce88ffcc6cb893b618',
  'electron-v34.5.8-win32-x64.zip'
);
const dir = path.resolve('node_modules/electron/dist');

const logPath = path.resolve('extract-log.txt');
function log(message) {
  fs.appendFileSync(logPath, `${new Date().toISOString()} ${message}\n`);
}

log(`zip exists ${fs.existsSync(zip)} ${fs.statSync(zip).size}`);
log(`dest ${dir}`);

const pending = extract(zip, { dir });
log(`extract returned ${pending && pending.constructor && pending.constructor.name}`);
pending
  .then(() => {
    log(`extracted ${fs.existsSync(path.join(dir, 'electron.exe'))}`);
  })
  .catch((error) => {
    log(`extract failed ${error && error.stack ? error.stack : error}`);
    process.exitCode = 1;
  });
