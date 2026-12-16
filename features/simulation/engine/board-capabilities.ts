import { TargetBoard } from '@/types';
import type { BoardSimulationCapability } from '../types/simulation.types';

const BOARD_SIMULATION_CAPABILITIES: Record<TargetBoard, BoardSimulationCapability> = {
  [TargetBoard.ARDUINO_UNO]: {
    board: TargetBoard.ARDUINO_UNO,
    mode: 'REAL_INSTRUCTION_EMULATION',
    engineName: 'avr8js ATmega328P Core',
    mcu: 'ATmega328P',
    clockHz: 16_000_000,
    supportsHexSimulation: true,
    notice:
      'Executes real ATmega328P Intel HEX machine instructions in a Web Worker (GPIO, Timer PWM, ADC, USART, and TWI/I2C).',
  },
  [TargetBoard.ARDUINO_NANO]: {
    board: TargetBoard.ARDUINO_NANO,
    mode: 'REAL_INSTRUCTION_EMULATION',
    engineName: 'avr8js ATmega328P Core',
    mcu: 'ATmega328P',
    clockHz: 16_000_000,
    supportsHexSimulation: true,
    notice:
      'Executes real ATmega328P Intel HEX firmware binaries (GPIO, Timer PWM, ADC A0-A5, USART, TWI/I2C).',
  },
  [TargetBoard.ARDUINO_MEGA]: {
    board: TargetBoard.ARDUINO_MEGA,
    mode: 'REAL_INSTRUCTION_EMULATION',
    engineName: 'avr8js ATmega2560 Core',
    mcu: 'ATmega2560',
    clockHz: 16_000_000,
    supportsHexSimulation: true,
    notice:
      'Executes AVR ATmega2560 Intel HEX firmware binaries with extended flash addressing and Mega GPIO ports.',
  },
  [TargetBoard.ESP32_DEVKIT]: {
    board: TargetBoard.ESP32_DEVKIT,
    mode: 'COMPILE_AND_VALIDATE_ONLY',
    engineName: 'DRC & Local Runtime Compiler',
    mcu: 'ESP32 (Xtensa LX6)',
    clockHz: 240_000_000,
    supportsHexSimulation: false,
    notice:
      'ESP32 DevKit supports pinout inspection, electrical DRC checks, and firmware compilation via Local Runtime. Xtensa LX6 CPU emulation is not claimed in-browser.',
  },
  [TargetBoard.ESP8266_NODEMCU]: {
    board: TargetBoard.ESP8266_NODEMCU,
    mode: 'COMPILE_AND_VALIDATE_ONLY',
    engineName: 'DRC & Local Runtime Compiler',
    mcu: 'ESP8266 (Tensilica L106)',
    clockHz: 80_000_000,
    supportsHexSimulation: false,
    notice:
      'ESP8266 NodeMCU supports pinout inspection, electrical DRC checks, and compilation via Local Runtime. Tensilica L106 CPU emulation is unsupported in-browser.',
  },
  [TargetBoard.RASPBERRY_PI_PICO]: {
    board: TargetBoard.RASPBERRY_PI_PICO,
    mode: 'COMPILE_AND_VALIDATE_ONLY',
    engineName: 'DRC & Local Runtime Compiler',
    mcu: 'RP2040 (Dual Cortex-M0+)',
    clockHz: 133_000_000,
    supportsHexSimulation: false,
    notice:
      'Raspberry Pi Pico supports pinout inspection, electrical DRC checks, and compilation via Local Runtime. ARM Cortex-M0+ CPU emulation is unsupported in-browser.',
  },
  [TargetBoard.STM32_NUCLEO]: {
    board: TargetBoard.STM32_NUCLEO,
    mode: 'COMPILE_AND_VALIDATE_ONLY',
    engineName: 'DRC Validator',
    mcu: 'STM32 ARM Cortex-M4',
    clockHz: 84_000_000,
    supportsHexSimulation: false,
    notice:
      'STM32 Nucleo supports electrical design rule checks only; instruction simulation is unavailable.',
  },
  [TargetBoard.CUSTOM_GENERIC]: {
    board: TargetBoard.CUSTOM_GENERIC,
    mode: 'COMPILE_AND_VALIDATE_ONLY',
    engineName: 'Netlist & DRC Validator',
    mcu: 'Generic Breadboard',
    clockHz: 16_000_000,
    supportsHexSimulation: false,
    notice: 'Select an AVR target board (Arduino Uno, Nano, or Mega 2560) to run instruction-level MCU simulation.',
  },
};

export function getBoardSimulationCapability(board: TargetBoard): BoardSimulationCapability {
  return BOARD_SIMULATION_CAPABILITIES[board] ?? BOARD_SIMULATION_CAPABILITIES[TargetBoard.CUSTOM_GENERIC];
}
