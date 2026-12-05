// SPDX-License-Identifier: GPL-3.0-only
// Sign a protocol profile with the user's Ed25519 private key.
// Usage:
//   node scripts/sign-profile.cjs --key <private-key.pem> <profile.json> [profile.json.sig]
// The private key NEVER leaves the user's machine: this script only reads
// the PEM file you point it at and writes the base64 signature next to the
// profile (default `<profile>.sig`). It never prints the key, never uploads
// anything, and the key file must not be committed to any repo.
// After signing, verify before publishing:
//   node --test src/native/protocol-profile.test.cjs
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function usage() {
  console.error('用法：node scripts/sign-profile.cjs --key <private-key.pem> <profile.json> [profile.json.sig]');
  process.exit(2);
}

const args = process.argv.slice(2);
let keyPath = '';
const positional = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--key' || args[i] === '--key-file') {
    keyPath = args[i + 1] || '';
    i += 1;
  } else if (args[i].startsWith('--key=')) {
    keyPath = args[i].slice('--key='.length);
  } else {
    positional.push(args[i]);
  }
}
if (!keyPath || positional.length < 1 || positional.length > 2) usage();

const profilePath = path.resolve(positional[0]);
const sigPath = positional[1] ? path.resolve(positional[1]) : `${profilePath}.sig`;

const profileBytes = fs.readFileSync(profilePath);
if (profileBytes.length === 0 || profileBytes.length > 256 * 1024) {
  console.error('profile 为空或超过 256 KiB 上限，拒绝签名');
  process.exit(1);
}
let profile;
try {
  profile = JSON.parse(profileBytes.toString('utf8'));
} catch (error) {
  console.error(`profile 不是合法 JSON：${error.message}`);
  process.exit(1);
}
const { validateProfile } = require('../src/native/protocol-profile');
try {
  validateProfile(profile);
} catch (error) {
  console.error(`profile 未通过校验：${error.message}`);
  process.exit(1);
}

const privateKey = crypto.createPrivateKey(fs.readFileSync(path.resolve(keyPath), 'utf8'));
const publicKey = crypto.createPublicKey(privateKey);
const pubRaw = publicKey.export({ type: 'spki', format: 'der' }).subarray(-32);
const signature = crypto.sign(null, profileBytes, privateKey);
fs.writeFileSync(sigPath, `${signature.toString('base64')}\n`);
console.log(`已签名：${profilePath}`);
console.log(`签名文件：${sigPath}`);
console.log(`profile_version：${profile.profile_version}`);
console.log(`公钥（base64，随包发，须与 protocol-profile.js 内嵌的一致）：${pubRaw.toString('base64')}`);
console.log(`公钥指纹（SHA-256 hex）：${crypto.createHash('sha256').update(pubRaw).digest('hex')}`);
