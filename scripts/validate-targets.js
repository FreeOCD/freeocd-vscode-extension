#!/usr/bin/env node
/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026, FreeOCD. All Rights Reserved.
 */

const fs = require('node:fs');
const path = require('node:path');
const { targetDefinitionSchema, TARGET_ID_PATTERN } = require('../src/target/target-schema.ts');

const NON_TARGET_FILES = new Set(['index.json', 'probe-filters.json']);

function validateTargets(root) {
  const errors = [];
  const fail = (file, message) => errors.push(`${file}: ${message}`);
  const read = (file) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(root, file), 'utf8'));
    } catch (err) {
      fail(file, err.message);
      return undefined;
    }
  };
  const targetIds = new Set();
  const files = fs.readdirSync(root, { recursive: true, withFileTypes: true });
  for (const entry of files) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) {
      continue;
    }
    const file = path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/');
    if (NON_TARGET_FILES.has(file)) {
      continue;
    }
    const raw = read(file);
    if (raw === undefined) {
      continue;
    }
    const result = targetDefinitionSchema.safeParse(raw);
    if (!result.success) {
      for (const issue of result.error.issues) {
        fail(file, `${issue.path.join('.') || '(root)'}: ${issue.message}`);
      }
      continue;
    }
    const id = file.slice(0, -5);
    if (result.data.id !== id) {
      fail(file, `target id ${result.data.id} does not match its path (${id})`);
      continue;
    }
    targetIds.add(id);
  }

  const indexFile = 'index.json';
  const index = read(indexFile)?.targets;
  if (!Array.isArray(index) || index.length === 0) {
    fail(indexFile, 'targets must be a non-empty array');
  } else {
    const indexed = new Set();
    for (const id of index) {
      if (typeof id !== 'string' || !TARGET_ID_PATTERN.test(id)) {
        fail(indexFile, `invalid target id: ${JSON.stringify(id)}`);
      } else if (indexed.has(id)) {
        fail(indexFile, `duplicate target id: ${id}`);
      } else if (!targetIds.has(id)) {
        fail(indexFile, `no valid target definition for ${id}`);
      }
      indexed.add(id);
    }
  }

  const filterFile = 'probe-filters.json';
  const vendorIds = read(filterFile)?.vendorIds;
  if (!Array.isArray(vendorIds) || vendorIds.length === 0) {
    fail(filterFile, 'vendorIds must be a non-empty array');
  } else {
    const seen = new Set();
    for (const entry of vendorIds) {
      const vid = entry?.vid;
      if (typeof vid !== 'string' || !/^0x[0-9a-fA-F]{4}$/u.test(vid)) {
        fail(filterFile, `invalid 16-bit VID: ${JSON.stringify(vid)}`);
        continue;
      }
      const value = Number(vid);
      if (seen.has(value)) {
        fail(filterFile, `duplicate VID: ${vid}`);
      }
      seen.add(value);
    }
  }
  return { errors, count: targetIds.size };
}

function main() {
  const root = path.resolve(__dirname, '..', 'vendor', 'freeocd-web', 'public', 'targets');
  if (!fs.existsSync(root)) {
    process.stderr.write(
      `[validate-targets] directory not found: ${root}\n` +
        '[validate-targets] did you forget to run `git submodule update --init --recursive`?\n'
    );
    process.exitCode = 1;
    return;
  }
  const { errors, count } = validateTargets(root);
  if (errors.length > 0) {
    for (const error of errors) {
      process.stderr.write(`[validate-targets] FAIL ${error}\n`);
    }
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`[validate-targets] all ${count} target JSON files, index and probe filters passed.\n`);
}

module.exports = { validateTargets };
if (require.main === module) {
  main();
}
