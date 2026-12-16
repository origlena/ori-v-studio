import test from 'node:test';
import assert from 'node:assert/strict';
import { TargetBoard } from '@/types';
import {
  DEPENDENCY_BOARD_PROFILES,
  DEPENDENCY_PACKAGES,
  isVerifiedOfficialUrl,
  resolveDependencyStatus,
} from './dependency-catalog';

test('Dependency Center catalog covers all 6 hardware targets and uses verified official URLs only', () => {
  const boards = new Set(DEPENDENCY_BOARD_PROFILES.map((b) => b.board));
  assert.ok(boards.has(TargetBoard.ARDUINO_UNO));
  assert.ok(boards.has(TargetBoard.ARDUINO_MEGA));
  assert.ok(boards.has(TargetBoard.ARDUINO_NANO));
  assert.ok(boards.has(TargetBoard.ESP32_DEVKIT));
  assert.ok(boards.has(TargetBoard.ESP8266_NODEMCU));
  assert.ok(boards.has(TargetBoard.RASPBERRY_PI_PICO));

  for (const pkg of DEPENDENCY_PACKAGES) {
    assert.ok(
      isVerifiedOfficialUrl(pkg.officialWebsiteUrl),
      `Unverified website URL on ${pkg.id}: ${pkg.officialWebsiteUrl}`
    );
    assert.ok(
      isVerifiedOfficialUrl(pkg.officialInstallDocsUrl),
      `Unverified install docs URL on ${pkg.id}: ${pkg.officialInstallDocsUrl}`
    );
  }
});

test('Dependency status resolver reports honest states across disconnected, missing, mismatch, and installed scenarios', () => {
  const avrPkg = DEPENDENCY_PACKAGES.find((p) => p.id === 'core-arduino-avr')!;
  const cliPkg = DEPENDENCY_PACKAGES.find((p) => p.id === 'arduino-cli')!;

  assert.equal(
    resolveDependencyStatus(avrPkg, 'disconnected', null).status,
    'Connection Required'
  );
  assert.equal(
    resolveDependencyStatus(avrPkg, 'mobile-unsupported', null).status,
    'Unsupported'
  );
  assert.equal(
    resolveDependencyStatus(avrPkg, 'detecting', null).status,
    'Detecting'
  );

  const missingCli = resolveDependencyStatus(cliPkg, 'connected', {
    detectedAt: '2026-12-16T00:00:00Z',
    platform: 'linux',
    arch: 'x64',
    arduinoCli: { installed: false, version: null, binaryName: null },
    cores: [],
    libraries: [],
    notes: [],
  });
  assert.equal(missingCli.status, 'Installation Required');

  const oldAvr = resolveDependencyStatus(avrPkg, 'connected', {
    detectedAt: '2026-12-16T00:00:00Z',
    platform: 'linux',
    arch: 'x64',
    arduinoCli: { installed: true, version: '1.1.1', binaryName: 'arduino-cli' },
    cores: [{ id: 'arduino:avr', name: 'Arduino AVR Boards', installedVersion: '1.8.3' }],
    libraries: [],
    notes: [],
  });
  assert.equal(oldAvr.status, 'Version Mismatch');

  const okAvr = resolveDependencyStatus(avrPkg, 'connected', {
    detectedAt: '2026-12-16T00:00:00Z',
    platform: 'linux',
    arch: 'x64',
    arduinoCli: { installed: true, version: '1.1.1', binaryName: 'arduino-cli' },
    cores: [{ id: 'arduino:avr', name: 'Arduino AVR Boards', installedVersion: '1.8.8' }],
    libraries: [{ name: 'Servo', version: '1.3.0' }],
    notes: [],
  });
  assert.equal(okAvr.status, 'Installed');
  assert.equal(okAvr.detectedVersion, '1.8.8');
});
