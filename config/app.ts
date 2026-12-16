import { TargetBoard } from '@/types';

export const APP_CONFIG = {
  name: 'ORI V STUDIO',
  shortName: 'ORI V',
  tagline: 'Design. Code. Simulate. Build.',
  milestone: 'Production Workspace',
  repoName: 'ori-v-studio',
  maxProjectsFreeTier: 10,
  maxStorageMbFreeTier: 250,
} as const;

export interface NavItem {
  label: string;
  href: string;
  iconName:
    | 'LayoutDashboard'
    | 'FolderKanban'
    | 'Compass'
    | 'Cpu'
    | 'PackageCheck'
    | 'BookOpen'
    | 'GraduationCap'
    | 'Settings';
}

export const WORKSPACE_NAV_ITEMS: NavItem[] = [
  { label: 'Dashboard', href: '/dashboard', iconName: 'LayoutDashboard' },
  { label: 'My Projects', href: '/projects', iconName: 'FolderKanban' },
  { label: 'Explore', href: '/explore', iconName: 'Compass' },
  { label: 'Components', href: '/components', iconName: 'Cpu' },
  { label: 'Dependencies', href: '/dashboard/dependencies', iconName: 'PackageCheck' },
  { label: 'Learning Hub', href: '/learn', iconName: 'BookOpen' },
  { label: 'Classroom', href: '/classroom', iconName: 'GraduationCap' },
  { label: 'Settings', href: '/settings', iconName: 'Settings' },
];

export const BOARD_LABELS: Record<TargetBoard, string> = {
  [TargetBoard.ARDUINO_UNO]: 'Arduino Uno R3 (ATmega328P)',
  [TargetBoard.ARDUINO_NANO]: 'Arduino Nano V3 (Classic ATmega328P)',
  [TargetBoard.ARDUINO_MEGA]: 'Arduino Mega 2560 (ATmega2560)',
  [TargetBoard.ESP32_DEVKIT]: 'ESP32 DevKit V1 (ESP-WROOM-32)',
  [TargetBoard.ESP8266_NODEMCU]: 'ESP8266 NodeMCU v1.0 (ESP-12E)',
  [TargetBoard.RASPBERRY_PI_PICO]: 'Raspberry Pi Pico (RP2040)',
  [TargetBoard.STM32_NUCLEO]: 'STM32 Nucleo-64 (ARM Cortex-M4)',
  [TargetBoard.CUSTOM_GENERIC]: 'Generic Breadboard Architecture',
};

export const BOARD_SHORT_LABELS: Record<TargetBoard, string> = {
  [TargetBoard.ARDUINO_UNO]: 'Arduino Uno R3',
  [TargetBoard.ARDUINO_NANO]: 'Arduino Nano V3',
  [TargetBoard.ARDUINO_MEGA]: 'Arduino Mega 2560',
  [TargetBoard.ESP32_DEVKIT]: 'ESP32 DevKit V1',
  [TargetBoard.ESP8266_NODEMCU]: 'ESP8266 NodeMCU',
  [TargetBoard.RASPBERRY_PI_PICO]: 'RP2040 Pico',
  [TargetBoard.STM32_NUCLEO]: 'STM32',
  [TargetBoard.CUSTOM_GENERIC]: 'Generic',
};

export const SUPPORTED_HARDWARE_SPECS = [
  {
    name: 'Arduino Uno R3',
    mcu: 'ATmega328P · 16 MHz · 5V Logic',
    io: '14 Digital · 6 Analog · UART / SPI / I2C / ICSP',
    status: 'Real AVR instruction simulation, electrical DRC & Local Runtime compilation',
    board: TargetBoard.ARDUINO_UNO,
  },
  {
    name: 'Arduino Mega 2560',
    mcu: 'ATmega2560 · 16 MHz · 5V Logic',
    io: '54 Digital · 16 Analog · 4× UART / SPI / I2C',
    status: 'Real AVR instruction simulation, electrical DRC & Local Runtime compilation',
    board: TargetBoard.ARDUINO_MEGA,
  },
  {
    name: 'Arduino Nano V3',
    mcu: 'ATmega328P TQFP-32 · 16 MHz · 5V Logic',
    io: '14 Digital · 8 Analog (A6/A7 analog-only) · Mini-USB',
    status: 'Real AVR instruction simulation, new/old bootloader & Local Runtime compilation',
    board: TargetBoard.ARDUINO_NANO,
  },
  {
    name: 'ESP32 DevKit V1',
    mcu: 'ESP-WROOM-32 · 240 MHz · 3.3V Logic',
    io: '30-Pin Dual Header · ADC / DAC / Touch / Wi-Fi / BLE',
    status: 'Interactive pinout, electrical DRC & Local Runtime compilation (Espressif Core)',
    board: TargetBoard.ESP32_DEVKIT,
  },
  {
    name: 'ESP8266 NodeMCU',
    mcu: 'ESP-12E Tensilica L106 · 80/160 MHz · 3.3V Logic',
    io: 'GPIO0–GPIO16 · 1× ADC (1.0V/3.3V divider) · Wi-Fi',
    status: 'Interactive pinout, electrical DRC & Local Runtime compilation (ESP8266 Core)',
    board: TargetBoard.ESP8266_NODEMCU,
  },
  {
    name: 'Raspberry Pi Pico',
    mcu: 'RP2040 Dual ARM Cortex-M0+ · 133 MHz · 3.3V Logic',
    io: '40-Pin Dual Header · 26 GPIO · 3 ADC · SWD Debug Pads',
    status: 'Interactive pinout, electrical DRC & Local Runtime compilation (RP2040 Core)',
    board: TargetBoard.RASPBERRY_PI_PICO,
  },
];

export const PRICING_TIERS = [
  {
    id: 'student-free',
    name: 'Student & Maker',
    audience: 'For individual learners and hobbyists',
    price: '$0',
    cadence: 'forever',
    cta: 'Start Building',
    ctaHref: '/auth/signup',
    highlighted: false,
    limits: [
      'Up to 10 cloud workspace projects',
      'AVR instruction-level CPU & peripheral simulation',
      'Full component library, DRC checks & pinout inspector',
      'User-managed Local Runtime compiler integration',
    ],
  },
  {
    id: 'pro-engineer',
    name: 'Pro Engineer',
    audience: 'For hardware teams and rapid prototyping',
    price: '$19',
    cadence: 'per month',
    cta: 'Create Pro Account',
    ctaHref: '/auth/signup?plan=pro',
    highlighted: true,
    limits: [
      'Unlimited private circuits & firmware repositories',
      'Multi-file C/C++ workspace with crash recovery',
      'Full Local Runtime diagnostic & ELF/HEX artifact pipeline',
      'BOM export, version revisions & team reviews',
    ],
  },
  {
    id: 'classroom',
    name: 'Lab & Classroom',
    audience: 'For university engineering labs and bootcamps',
    price: '$149',
    cadence: 'per cohort / term',
    cta: 'Explore Classroom',
    ctaHref: '/classroom',
    highlighted: false,
    limits: [
      'Up to 60 student seats per lab section',
      'Starter assignment distribution & submission views',
      'Shared lab component libraries and rubrics',
      'Dedicated Firebase Firestore workspace isolation',
    ],
  },
];
