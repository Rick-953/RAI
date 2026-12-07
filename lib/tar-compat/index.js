'use strict';

const tar = require('tar');

exports.extract = ({ sync, ...options }) => {
  // sqlite3 deletes a case-conflicting header immediately after extraction.
  if (sync) return tar.extractSync(options);
  if (options.file) return tar.extract(options);
  // node-gyp passes its checksummed header stream through Node's pipeline().
  return input => tar.extract({ ...options, input });
};
