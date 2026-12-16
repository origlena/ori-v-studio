import { TargetBoard } from '@/types';
import type { EmulatorAdapter } from '../core/emulator-adapter';
import { AvrEmulatorAdapter } from './avr-adapter';
import { Rp2040EmulatorAdapter } from './rp2040-adapter';
import { Esp32EmulatorAdapter } from './esp32-adapter';
import { UnsupportedArchitectureAdapter } from './stm32-adapter';

export function createEmulatorAdapterForBoard(board: TargetBoard): EmulatorAdapter {
  switch (board) {
    case TargetBoard.ARDUINO_UNO:
    case TargetBoard.ARDUINO_NANO:
    case TargetBoard.ARDUINO_MEGA:
      return new AvrEmulatorAdapter();
    case TargetBoard.RASPBERRY_PI_PICO:
      return new Rp2040EmulatorAdapter();
    case TargetBoard.ESP32_DEVKIT:
      return new Esp32EmulatorAdapter();
    case TargetBoard.STM32_NUCLEO:
      return new UnsupportedArchitectureAdapter(
        'stm32',
        'STM32 Nucleo Cortex-M4 emulation is reserved as a Tier 4 future target and is not implemented yet.'
      );
    case TargetBoard.CUSTOM_GENERIC:
    default:
      return new UnsupportedArchitectureAdapter(
        'unsupported',
        'No concrete microcontroller board selected. Choose Arduino Uno, Nano, Mega 2560, or Raspberry Pi Pico.'
      );
  }
}

export { AvrEmulatorAdapter } from './avr-adapter';
export { Rp2040EmulatorAdapter } from './rp2040-adapter';
export { Esp32EmulatorAdapter, ESP32_COMPATIBILITY_REPORT } from './esp32-adapter';
export { UnsupportedArchitectureAdapter } from './stm32-adapter';
