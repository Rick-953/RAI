'use strict';
const fs = require('node:fs');
const path = require('node:path');

// Static contracts cover both the boot script and the feature entry points.
function read(name) {
  return fs.readFileSync(path.resolve(__dirname, '../public', name), 'utf8').replaceAll('\r\n', '\n');
}
const app = ['app.js', 'chat-send.js', 'chatflow-canvas.js', 'attachment-upload.js', 'admin.js', 'diagram-viewer.js'].map(read).join('\n');
const styles = ['styles.css', 'settings.css', 'admin.css', 'chatflow-canvas.css', 'diagram-viewer.css'].map(read).join('\n');
module.exports = { app, styles };
