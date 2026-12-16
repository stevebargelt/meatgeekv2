#!/usr/bin/env node
// #966: the Device driver's command-line adapter, run from source through
// ts-node (a root devDependency; `npm ci` installs it). Usage: the comment at
// the top of ../src/cli/commands.ts, and the README.
'use strict';
const path = require('path');

require('ts-node').register({
  transpileOnly: true,
  project: path.join(__dirname, '..', 'tsconfig.cli.json'),
});
require('../src/cli/main.ts');
