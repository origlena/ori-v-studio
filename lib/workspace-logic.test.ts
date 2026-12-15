import test from 'node:test';
import assert from 'node:assert/strict';
import {
  clampPanelSize,
  computeNextNodePosition,
  filterHardwareComponents,
  filterProjects,
  serializeProjectForExport,
  snapToGrid,
} from './workspace-logic';
import { HARDWARE_COMPONENT_CATALOG, INITIAL_DEMO_PROJECTS } from '../config/templates';
import { TargetBoard } from '../types';

test('clampPanelSize respects min and max bounds', () => {
  assert.equal(clampPanelSize(120, { min: 200, max: 360 }), 200);
  assert.equal(clampPanelSize(500, { min: 200, max: 360 }), 360);
  assert.equal(clampPanelSize(275.4, { min: 200, max: 360 }), 275);
});

test('snapToGrid rounds coordinates to nearest 24px engineering grid step', () => {
  assert.equal(snapToGrid(25), 24);
  assert.equal(snapToGrid(37), 48);
  assert.equal(snapToGrid(96), 96);
});

test('filterProjects matches query text and board filter accurately', () => {
  const espOnly = filterProjects(INITIAL_DEMO_PROJECTS, '', TargetBoard.ESP32_DEVKIT);
  assert.equal(espOnly.length, 1);
  assert.equal(espOnly[0].id, 'demo-esp32-env-node');

  const roverSearch = filterProjects(INITIAL_DEMO_PROJECTS, 'ultrasonic', 'all');
  assert.equal(roverSearch.length, 1);
  assert.equal(roverSearch[0].id, 'demo-rover-avoidance');

  const emptyResult = filterProjects(INITIAL_DEMO_PROJECTS, 'nonexistent-xyz', 'all');
  assert.equal(emptyResult.length, 0);
});

test('filterHardwareComponents filters by category and search query', () => {
  const sensors = filterHardwareComponents(HARDWARE_COMPONENT_CATALOG, '', 'Sensors');
  assert.ok(sensors.length >= 3);
  assert.ok(sensors.every((c) => c.category === 'Sensors'));

  const oled = filterHardwareComponents(HARDWARE_COMPONENT_CATALOG, 'ssd1306', 'All');
  assert.equal(oled.length, 1);
  assert.equal(oled[0].id, 'display-ssd1306');
});

test('computeNextNodePosition offsets newly placed components cleanly on the grid', () => {
  const p0 = computeNextNodePosition([]);
  assert.deepEqual(p0, { x: 96, y: 96 });
  const p1 = computeNextNodePosition(INITIAL_DEMO_PROJECTS[0].circuitNodes);
  assert.equal(p1.x % 24, 0);
  assert.equal(p1.y % 24, 0);
});

test('serializeProjectForExport produces parseable JSON matching project metadata', () => {
  const json = serializeProjectForExport(INITIAL_DEMO_PROJECTS[0]);
  const parsed = JSON.parse(json) as { name: string; files: unknown[]; board: string };
  assert.equal(parsed.name, INITIAL_DEMO_PROJECTS[0].name);
  assert.equal(parsed.board, INITIAL_DEMO_PROJECTS[0].board);
  assert.equal(parsed.files.length, INITIAL_DEMO_PROJECTS[0].files.length);
});
