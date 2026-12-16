export enum TargetBoard {
  ARDUINO_UNO = 'arduino-uno',
  ARDUINO_NANO = 'arduino-nano',
  ARDUINO_MEGA = 'arduino-mega',
  ESP32_DEVKIT = 'esp32-devkit',
  ESP8266_NODEMCU = 'esp8266-nodemcu',
  RASPBERRY_PI_PICO = 'rp2040-pico',
  STM32_NUCLEO = 'stm32-nucleo',
  CUSTOM_GENERIC = 'custom-generic',
}

export enum ProjectTemplateId {
  BLANK = 'blank',
  ARDUINO_STARTER = 'arduino-starter',
  ESP32_STARTER = 'esp32-starter',
  ROBOTICS = 'robotics',
  SENSOR = 'sensor',
  IMPORT = 'import',
}

export enum ProjectVisibility {
  PRIVATE = 'private',
  UNLISTED = 'unlisted',
  PUBLIC = 'public',
}

export enum ThemePreference {
  DARK = 'dark',
  LIGHT = 'light',
  SYSTEM = 'system',
}

export enum SaveStatus {
  SAVED = 'saved',
  UNSAVED = 'unsaved',
  SAVING = 'saving',
  ERROR = 'error',
}

export enum SimulationShellStatus {
  IDLE = 'idle',
  SHELL_CHECK = 'shell-check',
  STOPPED = 'stopped',
}

export type WireSignalType = 'power' | 'ground' | 'signal' | 'communication' | 'digital';

export interface CircuitComponentNode {
  instanceId: string;
  componentId: string;
  label: string;
  category: HardwareCategory;
  x: number;
  y: number;
  rotation: number;
  pins: string[];
  properties?: {
    boardVariantId?: string;
    resistanceOhms?: number;
    ledColor?: 'red' | 'green' | 'blue' | 'amber';
    potentiometerRatio?: number;
    distanceCm?: number;
    temperatureC?: number;
    humidityPct?: number;
    pressed?: boolean;
  };
}

export interface CircuitWire {
  id: string;
  fromInstanceId: string;
  fromPin: string;
  toInstanceId: string;
  toPin: string;
  color: string;
  signalType?: WireSignalType;
  waypoints?: Array<{ x: number; y: number }>;
}

export interface ProjectFile {
  id: string;
  name: string;
  language: 'cpp' | 'python' | 'json' | 'markdown';
  content: string;
}

export interface ProjectLibrarySpec {
  name: string;
  version: string;
}

export interface ProjectRecord {
  id: string;
  projectId: string;
  name: string;
  description: string;
  board: TargetBoard;
  templateId: ProjectTemplateId;
  visibility: ProjectVisibility;
  ownerId: string;
  ownerName: string;
  createdAt: string;
  updatedAt: string;
  files: ProjectFile[];
  libraries?: ProjectLibrarySpec[];
  mainFile?: string;
  circuitNodes: CircuitComponentNode[];
  wires: CircuitWire[];
  tags: string[];
  isDemoData: boolean;
}

export type HardwareCategory =
  | 'Microcontrollers'
  | 'Sensors'
  | 'Actuators'
  | 'Displays'
  | 'Power & Passives'
  | 'Communication';

export interface HardwareComponentSpec {
  id: string;
  name: string;
  shortName: string;
  category: HardwareCategory;
  voltage: string;
  interfaceType: string;
  pins: string[];
  description: string;
  datasheetSummary: string;
}

export interface ConsoleEntry {
  id: string;
  timestamp: string;
  level: 'info' | 'warning' | 'error' | 'system';
  source: 'workspace' | 'shell' | 'firebase' | 'editor' | 'compiler';
  message: string;
}

export interface UserProfile {
  id: string;
  name: string;
  email: string;
  role: string;
  accountRole: 'student' | 'engineer' | 'teacher' | 'admin';
  organization: string;
  bio: string;
  avatarUrl?: string;
  emailVerified: boolean;
  plan: 'Student Free' | 'Pro Engineer' | 'Lab & Classroom';
  isDemoUser: boolean;
  connectedProviders: {
    github: boolean;
    google: boolean;
    firebase: boolean;
  };
}

export interface CommunityProject {
  id: string;
  title: string;
  author: string;
  organization: string;
  board: TargetBoard;
  category: 'Robotics' | 'IoT Telemetry' | 'Embedded Systems' | 'Sensors';
  description: string;
  componentsCount: number;
  forks: number;
  updatedAt: string;
  image?: string;
  templateId: ProjectTemplateId;
  starterCode: string;
  defaultNodes: CircuitComponentNode[];
}

export interface LearningModule {
  id: string;
  title: string;
  track: 'Electronics' | 'Microcontrollers' | 'Robotics' | 'IoT';
  level: 'Beginner' | 'Intermediate' | 'Advanced';
  durationMinutes: number;
  lessonsCount: number;
  summary: string;
  recommendedTemplate: ProjectTemplateId;
}

export interface ClassroomCohort {
  id: string;
  name: string;
  courseCode: string;
  instructor: string;
  term: string;
  studentCount: number;
  activeLab: string;
  nextDeadline: string;
  board: TargetBoard;
}

export interface ProjectTemplateDefinition {
  id: ProjectTemplateId;
  title: string;
  subtitle: string;
  board: TargetBoard;
  category: string;
  defaultFileName: string;
  language: 'cpp' | 'python';
  starterCode: string;
  defaultNodes: CircuitComponentNode[];
  defaultWires: CircuitWire[];
  tags: string[];
}
