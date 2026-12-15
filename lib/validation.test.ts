import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createProjectSchema,
  loginSchema,
  parseImportedProjectJson,
  signupSchema,
} from './validation';
import { ProjectTemplateId, ProjectVisibility, TargetBoard } from '../types';

test('loginSchema rejects malformed email and short passwords', () => {
  const bad = loginSchema.safeParse({ email: 'not-an-email', password: '123' });
  assert.equal(bad.success, false);

  const ok = loginSchema.safeParse({ email: 'eng@oriv.io', password: 'Password1' });
  assert.equal(ok.success, true);
});

test('signupSchema enforces password match and complexity', () => {
  const mismatch = signupSchema.safeParse({
    name: 'Elena',
    email: 'elena@oriv.io',
    password: 'Password1',
    confirmPassword: 'Password2',
  });
  assert.equal(mismatch.success, false);

  const valid = signupSchema.safeParse({
    name: 'Elena Rostova',
    email: 'elena@oriv.io',
    password: 'Password1',
    confirmPassword: 'Password1',
  });
  assert.equal(valid.success, true);
});

test('createProjectSchema validates valid project payloads and rejects short names', () => {
  const shortName = createProjectSchema.safeParse({
    name: 'A',
    board: TargetBoard.ESP32_DEVKIT,
    templateId: ProjectTemplateId.ESP32_STARTER,
    visibility: ProjectVisibility.PRIVATE,
  });
  assert.equal(shortName.success, false);

  const ok = createProjectSchema.safeParse({
    name: 'ESP32 Weather Station',
    description: 'BME280 telemetry node',
    board: TargetBoard.ESP32_DEVKIT,
    templateId: ProjectTemplateId.SENSOR,
    visibility: ProjectVisibility.PUBLIC,
  });
  assert.equal(ok.success, true);
});

test('parseImportedProjectJson validates valid archives and rejects malformed JSON or empty files', () => {
  assert.equal(parseImportedProjectJson('').success, false);
  assert.equal(parseImportedProjectJson('{invalid').success, false);
  assert.equal(parseImportedProjectJson(JSON.stringify({ name: 'Test', files: [] })).success, false);

  const validJson = JSON.stringify({
    name: 'Imported Telemetry Board',
    board: TargetBoard.ESP32_DEVKIT,
    files: [{ name: 'main.cpp', language: 'cpp', content: 'void setup() {}' }],
  });
  const parsed = parseImportedProjectJson(validJson);
  assert.equal(parsed.success, true);
  if (parsed.success) {
    assert.equal(parsed.data.name, 'Imported Telemetry Board');
    assert.equal(parsed.data.files.length, 1);
  }
});
