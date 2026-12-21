import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildInfoPlistXml,
  deepMergePlist,
  generateIosInfoPlists,
  mergeInfoPlistVariant,
  orderMergedPlistKeys,
  parseGenerateIosInfoPlistsArgs,
  writeFileIfChanged,
} from './generate-ios-info-plists.mjs';

test('deepMergePlist overlays scalars and merges nested dictionaries', () => {
  const merged = deepMergePlist(
    {
      CFBundleDisplayName: 'PokePaper',
      NSAppTransportSecurity: {
        NSAllowsArbitraryLoads: false,
      },
    },
    {
      CFBundleDisplayName: 'PokePaper Dev',
      NSAppTransportSecurity: {
        NSAllowsLocalNetworking: true,
      },
    }
  );

  assert.deepEqual(merged, {
    CFBundleDisplayName: 'PokePaper Dev',
    NSAppTransportSecurity: {
      NSAllowsArbitraryLoads: false,
      NSAllowsLocalNetworking: true,
    },
  });
});

test('deepMergePlist replaces arrays wholesale', () => {
  const merged = deepMergePlist(
    { UISupportedInterfaceOrientations: ['UIInterfaceOrientationPortrait'] },
    { UISupportedInterfaceOrientations: ['UIInterfaceOrientationLandscapeLeft'] }
  );

  assert.deepEqual(merged.UISupportedInterfaceOrientations, [
    'UIInterfaceOrientationLandscapeLeft',
  ]);
});

test('orderMergedPlistKeys follows canonical Info.plist key order', () => {
  const ordered = orderMergedPlistKeys({
    UIViewControllerBasedStatusBarAppearance: true,
    CFBundleDisplayName: 'PokePaper Dev',
    CFBundleDevelopmentRegion: 'en',
  });

  assert.deepEqual(Object.keys(ordered), [
    'CFBundleDevelopmentRegion',
    'CFBundleDisplayName',
    'UIViewControllerBasedStatusBarAppearance',
  ]);
});

test('mergeInfoPlistVariant merges shared and overlay plists from repo', () => {
  const repoRoot = process.cwd();
  const merged = mergeInfoPlistVariant({
    sharedPath: path.join(repoRoot, 'ios/App/App/Info.shared.plist'),
    overlayPath: path.join(repoRoot, 'ios/App/App/Info.dev.overlay.plist'),
  });

  assert.equal(merged.CFBundleDisplayName, 'PokePaper Dev');
  assert.equal(merged.ITSAppUsesNonExemptEncryption, false);
  assert.equal(merged.NSAppTransportSecurity.NSAllowsLocalNetworking, true);
  assert.equal(
    merged.NSLocalNetworkUsageDescription,
    'PokePaper needs access to your local network to connect to the development server on your computer.'
  );
  // Capacitor 9 builds from source and checks the DEBUG compilation condition.
  assert.equal(merged.CAPACITOR_DEBUG, undefined);
});

test('mergeInfoPlistVariant keeps the UIScene manifest in both variants', () => {
  // The iOS 27 SDK refuses to launch apps without a scene manifest, so both the
  // dev and prod builds must carry it through the shared plist. Since Capacitor 9
  // the AppDelegate builds the scene configuration in code (App.swift owns the
  // window), so the manifest only declares single-scene support and there is no
  // main storyboard.
  const repoRoot = process.cwd();

  for (const variant of ['dev', 'prod']) {
    const merged = mergeInfoPlistVariant({
      sharedPath: path.join(repoRoot, 'ios/App/App/Info.shared.plist'),
      overlayPath: path.join(repoRoot, `ios/App/App/Info.${variant}.overlay.plist`),
    });
    const manifest = merged.UIApplicationSceneManifest;

    assert.deepEqual(manifest, { UIApplicationSupportsMultipleScenes: false }, variant);
    assert.equal(merged.UIMainStoryboardFile, undefined, variant);

    const keys = Object.keys(merged);
    assert.ok(
      keys.indexOf('UIApplicationSceneManifest') < keys.indexOf('UILaunchStoryboardName'),
      `${variant}: UIApplicationSceneManifest should precede UILaunchStoryboardName`
    );
  }
});

test('mergeInfoPlistVariant locks iPhone to portrait and leaves iPad free', () => {
  const repoRoot = process.cwd();

  for (const variant of ['dev', 'prod']) {
    const merged = mergeInfoPlistVariant({
      sharedPath: path.join(repoRoot, 'ios/App/App/Info.shared.plist'),
      overlayPath: path.join(repoRoot, `ios/App/App/Info.${variant}.overlay.plist`),
    });

    assert.deepEqual(
      merged.UISupportedInterfaceOrientations,
      ['UIInterfaceOrientationPortrait'],
      variant
    );
    assert.deepEqual(
      merged['UISupportedInterfaceOrientations~ipad'],
      [
        'UIInterfaceOrientationPortrait',
        'UIInterfaceOrientationPortraitUpsideDown',
        'UIInterfaceOrientationLandscapeLeft',
        'UIInterfaceOrientationLandscapeRight',
      ],
      variant
    );
  }
});

test('generateIosInfoPlists writes outputs matching committed Info plists', () => {
  const repoRoot = process.cwd();
  const tempDir = mkdtempSync(path.join(os.tmpdir(), 'ios-info-plist-'));
  const outputs = {};

  generateIosInfoPlists({
    repoRoot,
    writeFileSyncFn: (filePath, contents) => {
      outputs[path.relative(repoRoot, filePath)] = contents;
    },
    log: () => undefined,
  });

  assert.equal(
    outputs['ios/App/App/Info.dev.plist'],
    readFileSync(path.join(repoRoot, 'ios/App/App/Info.dev.plist'), 'utf8')
  );
  assert.equal(
    outputs['ios/App/App/Info.prod.plist'],
    readFileSync(path.join(repoRoot, 'ios/App/App/Info.prod.plist'), 'utf8')
  );

  writeFileSync(path.join(tempDir, 'done'), 'ok');
});

test('generateIosInfoPlists with write:false performs a dry run without writing', () => {
  const writeCalls = [];

  generateIosInfoPlists({
    repoRoot: process.cwd(),
    write: false,
    writeFileSyncFn: (filePath) => {
      writeCalls.push(filePath);
    },
    log: () => undefined,
  });

  assert.equal(writeCalls.length, 0);
});

test('generateIosInfoPlists --check passes when outputs are current', () => {
  assert.doesNotThrow(() => {
    generateIosInfoPlists({
      repoRoot: process.cwd(),
      check: true,
      write: false,
    });
  });
});

test('generateIosInfoPlists --check fails when outputs are stale', () => {
  assert.throws(
    () =>
      generateIosInfoPlists({
        repoRoot: process.cwd(),
        check: true,
        write: false,
        readFileSyncFn: (filePath) => {
          if (filePath.endsWith('Info.dev.plist')) {
            return 'stale';
          }

          return readFileSync(filePath, 'utf8');
        },
      }),
    /stale for: ios\/App\/App\/Info\.dev\.plist/
  );
});

test('parseGenerateIosInfoPlistsArgs recognizes --check', () => {
  assert.deepEqual(parseGenerateIosInfoPlistsArgs(['--check']), { check: true });
  assert.deepEqual(parseGenerateIosInfoPlistsArgs([]), { check: false });
});

test('buildInfoPlistXml emits XML plist with trailing newline', () => {
  const xml = buildInfoPlistXml({ CFBundleDisplayName: 'PokePaper' });

  assert.match(xml, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
  assert.match(xml, /<key>CFBundleDisplayName<\/key>/);
  assert.ok(xml.endsWith('\n'));
});

test('writeFileIfChanged skips identical content and writes changes or new files', () => {
  const files = { '/tmp/same.plist': 'same', '/tmp/old.plist': 'old' };
  const writes = [];
  const options = {
    readFileSyncFn: (filePath) => {
      if (!(filePath in files)) {
        throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      }

      return files[filePath];
    },
    writeFileSyncFn: (filePath) => {
      writes.push(filePath);
    },
  };

  assert.equal(writeFileIfChanged('/tmp/same.plist', 'same', 'utf8', options), false);
  assert.equal(writeFileIfChanged('/tmp/old.plist', 'new', 'utf8', options), true);
  assert.equal(writeFileIfChanged('/tmp/missing.plist', 'new', 'utf8', options), true);
  assert.deepEqual(writes, ['/tmp/old.plist', '/tmp/missing.plist']);
});
