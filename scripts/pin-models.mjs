#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Writes models/<family>.json: every model file Offlane offers, where its
// maker publishes it at a fixed revision, its size and hash, and the
// licence text, card and notices that go with it. Run it to move to newer
// models, then review the diff: nothing is published that isn't pinned
// here.
//
//   node scripts/pin-models.mjs [family]
//
// Families: whisper, birefnet, qwen, tessdata-fast, tessdata-best,
// translation-models.
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { ROOT } from './lib.mjs';

const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');

async function get(url, as = 'json') {
  const response = await fetch(url, {
    headers: process.env.GH_TOKEN && url.startsWith('https://api.github.com')
      ? { authorization: `Bearer ${process.env.GH_TOKEN}` }
      : {},
  });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return as === 'json' ? response.json() : Buffer.from(await response.arrayBuffer());
}

/** A small text file (licence, card) pinned by its SHA-256. */
async function text(url, as) {
  const body = await get(url, 'buffer');
  return { url, sha256: sha256(body), size: body.length, as };
}

/** A Hugging Face repository's files at a revision, with their LFS hashes. */
async function hfFiles(repo, revision, dir = '') {
  const listed = await get(
    `https://huggingface.co/api/models/${repo}/tree/${revision}${dir ? `/${dir}` : ''}`,
  );
  return Object.fromEntries(listed.map((f) => [f.path, f]));
}

const hfUrl = (repo, revision, file) =>
  `https://huggingface.co/${repo}/resolve/${revision}/${file}`;

const families = {
  async whisper() {
    const repo = 'ggerganov/whisper.cpp';
    const revision = '5359861c739e955e79d9a303bcbc70fb988958b1';
    const files = await hfFiles(repo, revision);
    const model = (name, label) => ({
      id: name.replace(/^ggml-|\.bin$/g, ''),
      name: label,
      files: [
        {
          url: hfUrl(repo, revision, name),
          sha256: files[name].lfs.oid,
          size: files[name].size,
          as: name,
        },
      ],
    });
    return {
      name: 'Whisper models (ggml)',
      version: revision.slice(0, 12),
      summary: 'Speech recognition models for Transcribe, on whisper.cpp.',
      license: 'MIT',
      made: "OpenAI's Whisper models, converted to ggml by whisper.cpp's authors.",
      licenseCheck: { huggingface: repo, revision, expect: 'mit' },
      notices: [
        await text(
          'https://raw.githubusercontent.com/openai/whisper/86098128c0b4f24f0e2aa2994de830614b474227/LICENSE',
          'LICENSE-whisper.txt',
        ),
        await text(hfUrl(repo, revision, 'README.md'), 'CARD-whisper.cpp.md'),
      ],
      packages: [
        model('ggml-base.bin', 'Whisper Base'),
        model('ggml-small.bin', 'Whisper Small'),
        model('ggml-large-v3-turbo-q5_0.bin', 'Whisper Large v3 Turbo, 5-bit'),
      ],
    };
  },

  async birefnet() {
    const repo = 'onnx-community/BiRefNet_lite-ONNX';
    const revision = 'de15b22ba131738a16dff04aab8bdf8dc32e3ac1';
    const onnx = await hfFiles(repo, revision, 'onnx');
    // Full precision: on the processor, half precision is emulated and
    // runs half as fast (measured: 21 s against 51 s for a 1024 × 1024
    // picture on Apple silicon).
    const f = onnx['onnx/model.onnx'];
    return {
      name: 'BiRefNet Lite (ONNX)',
      version: revision.slice(0, 12),
      summary: 'Finds the subject of a photo, for Remove Background, on ONNX Runtime.',
      license: 'MIT',
      made: "BiRefNet's authors (Zheng Peng and others); converted to ONNX by onnx-community.",
      licenseCheck: { huggingface: repo, revision, expect: 'mit' },
      notices: [
        await text(
          'https://raw.githubusercontent.com/ZhengPeng7/BiRefNet/847fd9c325820b8b1649306d9f5afe0daf937f39/LICENSE',
          'LICENSE-BiRefNet.txt',
        ),
        await text(hfUrl(repo, revision, 'README.md'), 'CARD-BiRefNet_lite-ONNX.md'),
        await text(hfUrl('ZhengPeng7/BiRefNet_lite', 'aa62cd87eafb9cc43056d08ef3615a14628b831d', 'README.md'), 'CARD-BiRefNet_lite.md'),
      ],
      packages: [
        {
          id: 'birefnet-lite',
          name: 'BiRefNet Lite',
          files: [
            { url: hfUrl(repo, revision, f.path), sha256: f.lfs.oid, size: f.size, as: 'birefnet-lite.onnx' },
            await text(hfUrl(repo, revision, 'preprocessor_config.json'), 'birefnet-lite-preprocessor_config.json'),
          ],
        },
      ],
    };
  },

  async qwen() {
    const repo = 'unsloth/Qwen3.5-4B-GGUF';
    const revision = 'e87f176479d0855a907a41277aca2f8ee7a09523';
    const base = 'Qwen/Qwen3.5-4B';
    const baseRevision = '851bf6e806efd8d0a36b00ddf55e13ccb7b8cd0a';
    const files = await hfFiles(repo, revision);
    const name = 'Qwen3.5-4B-Q4_K_M.gguf';
    return {
      name: 'Qwen3.5 4B (GGUF, 4-bit)',
      version: revision.slice(0, 12),
      summary: 'A language model for Summarize, on llama.cpp.',
      license: 'Apache-2.0',
      made: "Alibaba's Qwen team; quantized to GGUF by Unsloth.",
      licenseCheck: [
        { huggingface: repo, revision, expect: 'apache-2.0' },
        { huggingface: base, revision: baseRevision, expect: 'apache-2.0' },
      ],
      notices: [
        await text(hfUrl(base, baseRevision, 'LICENSE'), 'LICENSE-Qwen3.5.txt'),
        await text(hfUrl(base, baseRevision, 'README.md'), 'CARD-Qwen3.5-4B.md'),
        await text(hfUrl(repo, revision, 'README.md'), 'CARD-Qwen3.5-4B-GGUF.md'),
      ],
      packages: [
        {
          id: 'qwen3.5-4b-q4_k_m',
          name: 'Qwen3.5 4B, 4-bit',
          files: [{ url: hfUrl(repo, revision, name), sha256: files[name].lfs.oid, size: files[name].size, as: name }],
        },
      ],
    };
  },

  async 'tessdata-fast'() {
    return tessdata('tessdata_fast', '87416418657359cb625c412a48b6e1d6d41c29bd', 'fast');
  },
  async 'tessdata-best'() {
    return tessdata('tessdata_best', 'e12c65a915945e4c28e237a9b52bc4a8f39a0cec', 'best');
  },

  async 'translation-models'() {
    const readme = 'https://raw.githubusercontent.com/mozilla/translations/69c16b73f5e907466799d79e14b8df2241479c41/README.md';
    const { data } = await get(
      'https://firefox.settings.services.mozilla.com/v1/buckets/main/collections/translations-models/records',
    );
    // The newest released version of each direction: records for one
    // channel only (a filter) are left out.
    const released = data.filter((r) => !r.filter_expression);
    const newest = new Map();
    const versionOf = (v) => v.split('.').map(Number);
    const newer = (a, b) => {
      const [x, y] = [versionOf(a), versionOf(b)];
      for (let i = 0; i < Math.max(x.length, y.length); i++) {
        if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
      }
      return false;
    };
    for (const r of released) {
      const pair = `${r.fromLang}-${r.toLang}`;
      const best = newest.get(pair);
      if (!best || newer(r.version, best)) newest.set(pair, r.version);
    }
    const packages = [...newest.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([pair, version]) => {
        const records = released.filter(
          (r) => `${r.fromLang}-${r.toLang}` === pair && r.version === version,
        );
        return {
          id: pair,
          name: pair,
          version,
          files: records
            .sort((a, b) => a.fileType.localeCompare(b.fileType))
            .map((r) => ({
              url: `https://firefox-settings-attachments.cdn.mozilla.net/${r.attachment.location}`,
              sha256: r.attachment.hash,
              size: r.attachment.size,
              as: `${pair}--${r.attachment.filename}`,
              type: r.fileType,
            })),
        };
      });
    return {
      name: "Mozilla's translation models",
      version: new Date().toISOString().slice(0, 10),
      summary: 'One model per language direction, to and from English, for Translate, on Mozilla’s translation engine.',
      license: 'MPL-2.0',
      made: "Mozilla's Firefox Translations models, as Firefox downloads them.",
      licenseCheck: { text: readme, expect: 'The model files are distributed under the MPL 2.0 license.' },
      notices: [
        await text(
          'https://raw.githubusercontent.com/mozilla/firefox-translations-models/e7957fc407441a5e3e35bbcbf9d60d9b35764618/LICENSE',
          'LICENSE-MPL-2.0.txt',
        ),
        await text(readme, 'README-mozilla-translations.md'),
      ],
      packages,
    };
  },
};

async function tessdata(repo, commit, kind) {
  const tree = await get(`https://api.github.com/repos/tesseract-ocr/${repo}/git/trees/${commit}?recursive=1`);
  const files = tree.tree.filter(
    (e) => e.type === 'blob' && /^(script\/)?[A-Za-z_]+\.traineddata$/.test(e.path),
  );
  return {
    name: `Tesseract language files (${kind})`,
    version: commit.slice(0, 12),
    summary: `What Tesseract reads each language and script with, for Extract Text: ${kind === 'fast' ? 'the fast set' : 'the best set, slower'}.`,
    license: 'Apache-2.0',
    made: 'The Tesseract project (tesseract-ocr).',
    licenseCheck: { github: `tesseract-ocr/${repo}`, expect: 'Apache-2.0' },
    notices: [
      await text(`https://raw.githubusercontent.com/tesseract-ocr/${repo}/${commit}/LICENSE`, `LICENSE-${repo}.txt`),
      await text(`https://raw.githubusercontent.com/tesseract-ocr/${repo}/${commit}/README.md`, `README-${repo}.md`),
    ],
    packages: files.map((e) => {
      const id = e.path.replace(/\.traineddata$/, '').replace('/', '-');
      return {
        id,
        name: id,
        files: [
          {
            url: `https://raw.githubusercontent.com/tesseract-ocr/${repo}/${commit}/${e.path}`,
            gitSha1: e.sha,
            size: e.size,
            as: `${id}.traineddata`,
          },
        ],
      };
    }),
  };
}

const wanted = process.argv[2] ? [process.argv[2]] : Object.keys(families);
for (const id of wanted) {
  const family = { id, ...(await families[id]()) };
  writeFileSync(path.join(ROOT, 'models', `${id}.json`), `${JSON.stringify(family, null, 2)}\n`);
  const bytes = family.packages.flatMap((p) => p.files).reduce((n, f) => n + f.size, 0);
  console.log(`${id}: ${family.packages.length} packages, ${(bytes / 1e6).toFixed(1)} MB`);
}
