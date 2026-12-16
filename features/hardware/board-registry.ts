import { TargetBoard } from '@/types';
import type { HardwareBoardDefinition, PinDefinition } from './board-metadata';
import {
  ALL_HARDWARE_DEFINITIONS,
  ARDUINO_MEGA_2560_BOARD,
  ARDUINO_NANO_V3_BOARD,
  ARDUINO_UNO_R3_BOARD,
  ESP32_DEVKIT_V1_BOARD,
  ESP8266_NODEMCU_BOARD,
  RASPBERRY_PI_PICO_BOARD,
} from './pin-mapping';

const BY_ID = new Map<string, HardwareBoardDefinition>();
const BY_COMPONENT_ID = new Map<string, HardwareBoardDefinition>();
const BY_TARGET_BOARD = new Map<TargetBoard, HardwareBoardDefinition>();
const PIN_INDEX = new Map<string, Map<string, PinDefinition>>();

for (const def of ALL_HARDWARE_DEFINITIONS) {
  BY_ID.set(def.id, def);
  BY_COMPONENT_ID.set(def.componentId, def);
  if (def.targetBoard) {
    BY_TARGET_BOARD.set(def.targetBoard, def);
  }
  const map = new Map<string, PinDefinition>();
  for (const pin of def.pins) {
    map.set(pin.id, pin);
  }
  PIN_INDEX.set(def.componentId, map);
}

export const SELECTABLE_BOARDS: HardwareBoardDefinition[] = [
  ARDUINO_UNO_R3_BOARD,
  ARDUINO_MEGA_2560_BOARD,
  ARDUINO_NANO_V3_BOARD,
  ESP32_DEVKIT_V1_BOARD,
  ESP8266_NODEMCU_BOARD,
  RASPBERRY_PI_PICO_BOARD,
];

export function getHardwareDefinitionById(id: string): HardwareBoardDefinition | undefined {
  return BY_ID.get(id) ?? BY_COMPONENT_ID.get(id);
}

export function getHardwareDefinitionByComponentId(
  componentId: string
): HardwareBoardDefinition | undefined {
  return BY_COMPONENT_ID.get(componentId) ?? BY_ID.get(componentId);
}

export function getBoardDefinitionByTargetBoard(
  board: TargetBoard
): HardwareBoardDefinition | undefined {
  return BY_TARGET_BOARD.get(board);
}

export function isMicrocontrollerComponent(componentId: string): boolean {
  const def = getHardwareDefinitionByComponentId(componentId);
  return def?.kind === 'board';
}

/**
 * Resolves a raw or legacy Sprint 01 pin ID (e.g. "GPIO21/SDA", "GND", "A4/SDA")
 * into its canonical verified PinDefinition on the hardware board/component.
 */
export function resolvePinDefinition(
  componentId: string,
  rawPinId: string
): PinDefinition | undefined {
  const def = getHardwareDefinitionByComponentId(componentId);
  if (!def) return undefined;

  const pinMap = PIN_INDEX.get(def.componentId);
  if (!pinMap) return undefined;

  const exact = pinMap.get(rawPinId);
  if (exact) return exact;

  const upper = rawPinId.trim().toUpperCase();
  const upperExact = pinMap.get(upper);
  if (upperExact) return upperExact;

  const aliasTarget = def.pinAliases?.[rawPinId] ?? def.pinAliases?.[upper];
  if (aliasTarget) {
    return pinMap.get(aliasTarget);
  }

  return undefined;
}

export function resolveCanonicalPinId(componentId: string, rawPinId: string): string {
  return resolvePinDefinition(componentId, rawPinId)?.id ?? rawPinId;
}
