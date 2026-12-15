import type { PinDefinition } from './board-metadata';

/**
 * Half-Size 400-Point Solderless Breadboard (83.0 mm x 55.0 mm, 2.54 mm pitch)
 *
 * Real internal electrical topology:
 * - Top positive power rail (`TP+1` .. `TP+25`): all 25 holes share internal net `RAIL_TOP_POS`
 * - Top negative power rail (`TN-1` .. `TN-25`): all 25 holes share internal net `RAIL_TOP_NEG`
 * - Bottom positive power rail (`BP+1` .. `BP+25`): all 25 holes share internal net `RAIL_BOT_POS`
 * - Bottom negative power rail (`BN-1` .. `BN-25`): all 25 holes share internal net `RAIL_BOT_NEG`
 *   (Top and bottom rails are electrically independent unless bridged with jumper wires.)
 * - Terminal strips: 30 columns (1..30) divided by center IC channel:
 *   - Rows A, B, C, D, E in column N share internal net `STRIP_T_<N>`
 *   - Rows F, G, H, I, J in column N share internal net `STRIP_B_<N>`
 */

export const BREADBOARD_WIDTH_MM = 83.0;
export const BREADBOARD_HEIGHT_MM = 55.0;
export const BREADBOARD_PITCH_MM = 2.54;
export const BREADBOARD_COLUMNS = 30;
export const BREADBOARD_TOP_ROWS = ['A', 'B', 'C', 'D', 'E'] as const;
export const BREADBOARD_BOTTOM_ROWS = ['F', 'G', 'H', 'I', 'J'] as const;

const START_X_MM = 4.67;

// Y positions in mm (accurate 2.54mm spacing with realistic rail & center channel gaps)
export const BB_Y = {
  TOP_NEG: 3.8,
  TOP_POS: 6.34,
  ROW_A: 12.68,
  ROW_B: 15.22,
  ROW_C: 17.76,
  ROW_D: 20.3,
  ROW_E: 22.84,
  CENTER_CHANNEL_Y: 27.5,
  ROW_F: 32.16,
  ROW_G: 34.7,
  ROW_H: 37.24,
  ROW_I: 39.78,
  ROW_J: 42.32,
  BOT_POS: 48.66,
  BOT_NEG: 51.2,
} as const;

/**
 * Rail hole X positions in mm: 5 groups of 5 holes (25 holes per rail), matching real BB-400 boards.
 */
function getRailHoleColumnIndex(railHoleNumber: number): number {
  // 1..25 arranged as 5 blocks of 5 with a 1-column spacer between blocks, starting at col index 1
  const zeroBased = railHoleNumber - 1;
  const group = Math.floor(zeroBased / 5);
  const withinGroup = zeroBased % 5;
  return 1 + group * 6 + withinGroup;
}

export function getBreadboardInternalGroup(pinId: string): string | null {
  const normalized = pinId.trim().toUpperCase();
  if (/^TP\+\d+$/.test(normalized)) return 'RAIL_TOP_POS';
  if (/^TN-\d+$/.test(normalized)) return 'RAIL_TOP_NEG';
  if (/^BP\+\d+$/.test(normalized)) return 'RAIL_BOT_POS';
  if (/^BN-\d+$/.test(normalized)) return 'RAIL_BOT_NEG';

  const stripMatch = /^([A-J])(\d{1,2})$/.exec(normalized);
  if (stripMatch) {
    const row = stripMatch[1];
    const col = Number(stripMatch[2]);
    if (col >= 1 && col <= BREADBOARD_COLUMNS) {
      if (row <= 'E') return `STRIP_T_${col}`;
      return `STRIP_B_${col}`;
    }
  }
  return null;
}

export function areBreadboardHolesInternallyConnected(pinA: string, pinB: string): boolean {
  const groupA = getBreadboardInternalGroup(pinA);
  const groupB = getBreadboardInternalGroup(pinB);
  return Boolean(groupA && groupB && groupA === groupB);
}

export function generateBreadboardPins(): PinDefinition[] {
  const pins: PinDefinition[] = [];
  const defaultVoltage = {
    nominal: 0,
    min: 0,
    max: 24,
    maxCurrentMa: 1000,
    note: 'Passive breadboard tie-point (rated up to 24V / 1A)',
  };

  // 4 power rails x 25 tie-points = 100 holes
  for (let i = 1; i <= 25; i++) {
    const colIdx = getRailHoleColumnIndex(i);
    const x = Number((START_X_MM + colIdx * BREADBOARD_PITCH_MM).toFixed(2));

    pins.push({
      id: `TN-${i}`,
      label: `-${i}`,
      type: 'breadboard',
      direction: 'passive',
      headerGroup: 'rail-top-neg',
      capabilities: ['breadboard-tie'],
      voltage: defaultVoltage,
      physicalPosition: { x, y: BB_Y.TOP_NEG },
      internalGroup: 'RAIL_TOP_NEG',
    });

    pins.push({
      id: `TP+${i}`,
      label: `+${i}`,
      type: 'breadboard',
      direction: 'passive',
      headerGroup: 'rail-top-pos',
      capabilities: ['breadboard-tie'],
      voltage: defaultVoltage,
      physicalPosition: { x, y: BB_Y.TOP_POS },
      internalGroup: 'RAIL_TOP_POS',
    });

    pins.push({
      id: `BP+${i}`,
      label: `+${i}`,
      type: 'breadboard',
      direction: 'passive',
      headerGroup: 'rail-bot-pos',
      capabilities: ['breadboard-tie'],
      voltage: defaultVoltage,
      physicalPosition: { x, y: BB_Y.BOT_POS },
      internalGroup: 'RAIL_BOT_POS',
    });

    pins.push({
      id: `BN-${i}`,
      label: `-${i}`,
      type: 'breadboard',
      direction: 'passive',
      headerGroup: 'rail-bot-neg',
      capabilities: ['breadboard-tie'],
      voltage: defaultVoltage,
      physicalPosition: { x, y: BB_Y.BOT_NEG },
      internalGroup: 'RAIL_BOT_NEG',
    });
  }

  // Terminal strips: 30 columns x 10 rows (A-E top, F-J bottom) = 300 holes
  const rowCoords: Array<{ row: string; y: number; half: 'T' | 'B' }> = [
    { row: 'A', y: BB_Y.ROW_A, half: 'T' },
    { row: 'B', y: BB_Y.ROW_B, half: 'T' },
    { row: 'C', y: BB_Y.ROW_C, half: 'T' },
    { row: 'D', y: BB_Y.ROW_D, half: 'T' },
    { row: 'E', y: BB_Y.ROW_E, half: 'T' },
    { row: 'F', y: BB_Y.ROW_F, half: 'B' },
    { row: 'G', y: BB_Y.ROW_G, half: 'B' },
    { row: 'H', y: BB_Y.ROW_H, half: 'B' },
    { row: 'I', y: BB_Y.ROW_I, half: 'B' },
    { row: 'J', y: BB_Y.ROW_J, half: 'B' },
  ];

  for (let col = 1; col <= BREADBOARD_COLUMNS; col++) {
    const x = Number((START_X_MM + (col - 1) * BREADBOARD_PITCH_MM).toFixed(2));
    for (const { row, y, half } of rowCoords) {
      pins.push({
        id: `${row}${col}`,
        label: `${row}${col}`,
        type: 'breadboard',
        direction: 'passive',
        headerGroup: half === 'T' ? `strip-t-${col}` : `strip-b-${col}`,
        capabilities: ['breadboard-tie'],
        voltage: defaultVoltage,
        physicalPosition: { x, y },
        internalGroup: `STRIP_${half}_${col}`,
      });
    }
  }

  return pins;
}

export const BREADBOARD_PINS: PinDefinition[] = generateBreadboardPins();

export function getBreadboardColumnXMm(col: number): number {
  return Number((START_X_MM + (col - 1) * BREADBOARD_PITCH_MM).toFixed(2));
}
