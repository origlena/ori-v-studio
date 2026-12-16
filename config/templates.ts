import {
  ClassroomCohort,
  CommunityProject,
  HardwareComponentSpec,
  LearningModule,
  ProjectRecord,
  ProjectTemplateDefinition,
  ProjectTemplateId,
  ProjectVisibility,
  TargetBoard,
} from '@/types';

export const HARDWARE_COMPONENT_CATALOG: HardwareComponentSpec[] = [
  {
    id: 'mcu-arduino-uno',
    name: 'Arduino Uno R3',
    shortName: 'UNO R3',
    category: 'Microcontrollers',
    voltage: '5V Logic (7-12V VIN)',
    interfaceType: 'UART / SPI / I2C',
    pins: ['5V', '3V3', 'GND', 'D2', 'D3', 'D9', 'D13', 'A0', 'A4/SDA', 'A5/SCL'],
    description: '8-bit ATmega328P development board widely used for embedded fundamentals and prototyping.',
    datasheetSummary: '32 KB Flash · 2 KB SRAM · 1 KB EEPROM · 16 MHz clock',
  },
  {
    id: 'mcu-esp32-devkit',
    name: 'ESP32 DevKit V1',
    shortName: 'ESP32',
    category: 'Microcontrollers',
    voltage: '3.3V Logic (5V USB)',
    interfaceType: 'Wi-Fi / BLE / I2C / SPI',
    pins: ['3V3', 'GND', 'GPIO2', 'GPIO4', 'GPIO16', 'GPIO17', 'GPIO21/SDA', 'GPIO22/SCL', 'VP/ADC'],
    description: 'Dual-core 32-bit wireless microcontroller designed for connected IoT nodes and edge telemetry.',
    datasheetSummary: '4 MB Flash · 520 KB SRAM · 240 MHz dual core · Wi-Fi + BLE 4.2',
  },
  {
    id: 'mcu-arduino-nano',
    name: 'Arduino Nano V3 (ATmega328P)',
    shortName: 'Nano V3',
    category: 'Microcontrollers',
    voltage: '5V Logic (7-12V VIN)',
    interfaceType: 'UART / SPI / I2C / Mini-USB',
    pins: ['5V', '3V3', 'GND_1', 'D2', 'D3', 'D9', 'D13', 'A0', 'A4', 'A5', 'A6', 'A7'],
    description: 'Compact breadboard-friendly ATmega328P Classic V3 board with Mini-B USB and A6/A7 analog-only inputs.',
    datasheetSummary: '32 KB Flash · 2 KB SRAM · 16 MHz · 45 × 18 mm classic Nano V3 pinout',
  },
  {
    id: 'mcu-arduino-mega',
    name: 'Arduino Mega 2560 R3',
    shortName: 'Mega 2560',
    category: 'Microcontrollers',
    voltage: '5V Logic (7-12V VIN)',
    interfaceType: '4× UART / SPI / I2C / 15× PWM',
    pins: ['5V', '3V3', 'GND_1', 'D2', 'D3', 'D9', 'D13', 'D18', 'D19', 'D20', 'D21', 'A0', 'A15'],
    description: 'High-pin-count ATmega2560 board with 54 digital I/O, 16 analog inputs, and 4 hardware serial ports.',
    datasheetSummary: '256 KB Flash · 8 KB SRAM · 4 KB EEPROM · 16 MHz clock',
  },
  {
    id: 'mcu-rp2040-pico',
    name: 'Raspberry Pi Pico',
    shortName: 'RP2040',
    category: 'Microcontrollers',
    voltage: '3.3V Logic',
    interfaceType: 'PIO / I2C / SPI / UART',
    pins: ['VBUS', '3V3_OUT', 'GND_3', 'GP0', 'GP1', 'GP14', 'GP15', 'GP26'],
    description: 'Dual Cortex-M0+ microcontroller featuring programmable I/O blocks for deterministic timing.',
    datasheetSummary: '2 MB QSPI Flash · 264 KB SRAM · 133 MHz · 8 PIO state machines',
  },
  {
    id: 'sensor-hcsr04',
    name: 'HC-SR04 Ultrasonic Rangefinder',
    shortName: 'HC-SR04',
    category: 'Sensors',
    voltage: '5V DC',
    interfaceType: 'Digital Pulse (TRIG / ECHO)',
    pins: ['VCC', 'TRIG', 'ECHO', 'GND'],
    description: 'Non-contact ultrasonic distance module for obstacle detection and robotics navigation.',
    datasheetSummary: 'Range 2 cm to 400 cm · Resolution 3 mm · 40 kHz acoustic burst',
  },
  {
    id: 'sensor-bme280',
    name: 'BME280 Environmental Sensor',
    shortName: 'BME280',
    category: 'Sensors',
    voltage: '3.3V DC',
    interfaceType: 'I2C / SPI',
    pins: ['VIN', 'GND', 'SCL', 'SDA'],
    description: 'Precision barometric pressure, relative humidity, and ambient temperature sensor breakout.',
    datasheetSummary: 'I2C addr 0x76/0x77 · ±1.0 hPa pressure · ±3% RH · ±1.0°C',
  },
  {
    id: 'sensor-mpu6050',
    name: 'MPU-6050 6-Axis IMU',
    shortName: 'MPU6050',
    category: 'Sensors',
    voltage: '3.3V - 5V DC',
    interfaceType: 'I2C',
    pins: ['VCC', 'GND', 'SCL', 'SDA', 'INT'],
    description: '3-axis accelerometer and 3-axis gyroscope for orientation tracking and balancing robots.',
    datasheetSummary: '16-bit ADC · Digital Motion Processor · Configurable ±2g to ±16g',
  },
  {
    id: 'actuator-l298n',
    name: 'L298N Dual H-Bridge Motor Driver',
    shortName: 'L298N',
    category: 'Actuators',
    voltage: '5V - 35V Motor Supply',
    interfaceType: 'PWM + Digital Direction',
    pins: ['12V', 'GND', '5V', 'ENA', 'IN1', 'IN2', 'IN3', 'IN4', 'ENB'],
    description: 'Dual full-bridge driver capable of controlling two DC gearmotors or one bipolar stepper.',
    datasheetSummary: '2A peak per channel · Logic 5V · On-board 5V regulator',
  },
  {
    id: 'actuator-sg90',
    name: 'SG90 Micro Servo Motor',
    shortName: 'SG90',
    category: 'Actuators',
    voltage: '4.8V - 6V DC',
    interfaceType: '50 Hz PWM Signal',
    pins: ['VCC', 'GND', 'PWM'],
    description: 'Compact 180-degree positional servo suited for pan-tilt sensor turrets and micro grippers.',
    datasheetSummary: '1.8 kg·cm torque · 0.1 s / 60° · 500–2400 µs pulse width',
  },
  {
    id: 'display-ssd1306',
    name: 'SSD1306 0.96" OLED Display',
    shortName: 'OLED 128x64',
    category: 'Displays',
    voltage: '3.3V - 5V DC',
    interfaceType: 'I2C (0x3C)',
    pins: ['VCC', 'GND', 'SCL', 'SDA'],
    description: 'High-contrast 128×64 monochrome OLED graphic module for live sensor readouts.',
    datasheetSummary: '128×64 pixels · Self-emissive · 400 kHz Fast-Mode I2C',
  },
  {
    id: 'passive-led-5mm',
    name: '5mm Indicator LED',
    shortName: 'LED 5mm',
    category: 'Power & Passives',
    voltage: '2.0V Forward (Series R Req.)',
    interfaceType: 'Digital Output Load',
    pins: ['ANODE', 'CATHODE'],
    description: 'Standard 5mm through-hole indicator diode. Always wire in series with a current-limiting resistor (220Ω–330Ω).',
    datasheetSummary: '2.0V Vf · 20 mA max continuous · Flat side marks Cathode (-)',
  },
  {
    id: 'passive-resistor-220',
    name: '220Ω Axial Resistor (¼W)',
    shortName: '220Ω Resistor',
    category: 'Power & Passives',
    voltage: '0.25W Max Dissipation',
    interfaceType: 'Passive Current Limiter',
    pins: ['T1', 'T2'],
    description: 'Through-hole 220Ω ±5% carbon-film resistor for LED current limiting and pull-up/pull-down networks.',
    datasheetSummary: '220Ω (Red-Red-Brown-Gold) · ±5% tolerance · 250 mW rated',
  },
  {
    id: 'passive-pushbutton',
    name: '6mm Tactile Pushbutton',
    shortName: 'Pushbutton',
    category: 'Power & Passives',
    voltage: 'Up to 12V / 50mA',
    interfaceType: 'Momentary Digital Input',
    pins: ['1A', '1B', '2A', '2B'],
    description: '4-pin momentary tactile switch with paired internal rails (1A-1B and 2A-2B) for digital input and reset wiring.',
    datasheetSummary: 'SPST-NO · 1A-1B & 2A-2B internally bridged · Use INPUT_PULLUP or external pull-down',
  },
  {
    id: 'passive-breadboard',
    name: 'Half-Size Solderless Breadboard',
    shortName: 'BB-400',
    category: 'Power & Passives',
    voltage: 'Up to 24V / 1A Rails',
    interfaceType: '400 Tie-Points (Real Nodes)',
    pins: ['TP+1', 'TN-1', 'A1', 'E1', 'F1', 'J1'],
    description: '400-point prototyping matrix with dual independent power rails and 30 split terminal rows (a–e / f–j).',
    datasheetSummary: '2.54 mm pitch · Phosphor bronze spring clips · 30 split terminal strips',
  },
  {
    id: 'comm-mqtt-bridge',
    name: 'Wi-Fi / MQTT Telemetry Node',
    shortName: 'MQTT Node',
    category: 'Communication',
    voltage: '3.3V Virtual Bus',
    interfaceType: 'TCP / MQTT 3.1.1',
    pins: ['TX', 'RX', 'NET'],
    description: 'Logical broker endpoint representation for publishing structured JSON sensor payloads.',
    datasheetSummary: 'QoS 0 / 1 topic routing · TLS endpoint ready (Sprint 03)',
  },
  {
    id: 'passive-rgb-led',
    name: 'Common-Cathode RGB LED',
    shortName: 'RGB LED',
    category: 'Power & Passives',
    voltage: '2.0–3.2V Vf per channel',
    interfaceType: '3-Channel PWM / Digital',
    pins: ['R', 'GND', 'G', 'B'],
    description: '5mm 4-pin RGB LED mixing red, green, and blue channels from MCU digital/PWM outputs.',
    datasheetSummary: 'Common Cathode · Wire R/G/B via 220Ω series resistors',
  },
  {
    id: 'passive-toggle-switch',
    name: 'SPDT Slide / Toggle Switch',
    shortName: 'Toggle SW',
    category: 'Power & Passives',
    voltage: 'Up to 24V / 100mA',
    interfaceType: 'Latching Digital Input',
    pins: ['NC', 'COM', 'NO'],
    description: 'Latching SPDT toggle switch bridging COM to NO when ON and COM to NC when OFF.',
    datasheetSummary: 'Interactive latching switch in browser hardware runtime',
  },
  {
    id: 'passive-potentiometer',
    name: '10kΩ Rotary Potentiometer',
    shortName: '10k Pot',
    category: 'Power & Passives',
    voltage: '0–5V Analog Divider',
    interfaceType: 'Analog ADC Input',
    pins: ['VCC', 'WIPER', 'GND'],
    description: 'Linear rotary potentiometer driving analog voltage (0..VCC) into MCU ADC pins.',
    datasheetSummary: '10kΩ B10K · Interactive 0–100% wiper knob during simulation',
  },
  {
    id: 'actuator-buzzer',
    name: 'Piezo Sounder / Buzzer',
    shortName: 'Buzzer',
    category: 'Actuators',
    voltage: '3.3V–5V Square Wave',
    interfaceType: 'Digital / tone() PWM',
    pins: ['POS', 'NEG'],
    description: 'Passive piezo sounder tracking digital toggle frequency and PWM duty.',
    datasheetSummary: '12mm piezo · Estimates tone frequency (Hz) from pin transitions',
  },
  {
    id: 'actuator-dc-motor',
    name: 'Brushed DC Hobby Motor',
    shortName: 'DC Motor',
    category: 'Actuators',
    voltage: '3V–6V DC',
    interfaceType: '2-Wire Polarity / PWM',
    pins: ['POS', 'NEG'],
    description: 'Miniature DC motor reporting CW/CCW direction and duty speed.',
    datasheetSummary: 'Approximate speed/direction model driven by H-bridge or GPIO',
  },
  {
    id: 'display-lcd1602',
    name: 'LCD 16×2 Character Display',
    shortName: 'LCD 16x2',
    category: 'Displays',
    voltage: '5V DC',
    interfaceType: 'HD44780 4-Bit Parallel',
    pins: ['VSS', 'VDD', 'V0', 'RS', 'RW', 'E', 'D4', 'D5', 'D6', 'D7'],
    description: '16×2 alphanumeric LCD decoding 4-bit HD44780 RS/E/D4–D7 writes live.',
    datasheetSummary: 'Compatible with Arduino LiquidCrystal 4-bit library',
  },
  {
    id: 'display-lcd1602-i2c',
    name: 'I2C LCD 16×2 Display',
    shortName: 'I2C LCD',
    category: 'Displays',
    voltage: '5V DC',
    interfaceType: 'I2C (0x27)',
    pins: ['GND', 'VCC', 'SDA', 'SCL'],
    description: 'HD44780 16×2 character LCD with PCF8574 I2C backpack at address 0x27.',
    datasheetSummary: '4-wire I2C bus (VCC, GND, SDA, SCL)',
  },
  {
    id: 'sensor-pir-digital',
    name: 'HC-SR501 PIR Motion Sensor',
    shortName: 'PIR Sensor',
    category: 'Sensors',
    voltage: '5V DC (3.3V OUT)',
    interfaceType: 'Digital Input',
    pins: ['VCC', 'OUT', 'GND'],
    description: 'Digital infrared motion sensor driving OUT HIGH/LOW on interactive trigger.',
    datasheetSummary: 'Active-HIGH 3.3V motion output pulse',
  },
  {
    id: 'sensor-ldr-analog',
    name: 'Analog Light Sensor (LDR)',
    shortName: 'LDR Analog',
    category: 'Sensors',
    voltage: '3.3V–5V DC',
    interfaceType: 'Analog ADC Input',
    pins: ['VCC', 'GND', 'AO'],
    description: 'Photoresistor divider driving AO voltage proportional to simulated ambient light.',
    datasheetSummary: '0–100% interactive light slider mapped to 0..VCC',
  },
  {
    id: 'power-supply-rail',
    name: 'Virtual Bench Power Supply',
    shortName: 'DC Supply',
    category: 'Power & Passives',
    voltage: '1.8V–12V Adjustable',
    interfaceType: 'Virtual Power Rail',
    pins: ['VOUT', 'GND'],
    description: 'Configurable DC voltage source with output enable switch and voltage slider.',
    datasheetSummary: 'Virtual regulated bench rail (1.8V–12V)',
  },
];

export const PROJECT_TEMPLATES: ProjectTemplateDefinition[] = [
  {
    id: ProjectTemplateId.BLANK,
    title: 'Blank Project',
    subtitle: 'Empty canvas and minimal main file for custom hardware architectures.',
    board: TargetBoard.CUSTOM_GENERIC,
    category: 'General',
    defaultFileName: 'main.cpp',
    language: 'cpp',
    tags: ['Custom', 'Blank'],
    starterCode: `// ORI V STUDIO — Blank Firmware Scaffold
#include <stdint.h>

void setup() {
  // Initialize pins, buses, and peripheral drivers here
}

void loop() {
  // Main execution cycle
}
`,
    defaultNodes: [
      {
        instanceId: 'node-bb-1',
        componentId: 'passive-breadboard',
        label: 'BB-400 Breadboard',
        category: 'Power & Passives',
        x: 96,
        y: 96,
        rotation: 0,
        pins: ['TP+1', 'TN-1', 'A1', 'E1', 'F1', 'J1'],
      },
    ],
    defaultWires: [],
  },
  {
    id: ProjectTemplateId.ARDUINO_STARTER,
    title: 'Arduino Starter',
    subtitle: 'Arduino Uno R3 wired with a 220Ω series resistor and 5mm status LED on D13.',
    board: TargetBoard.ARDUINO_UNO,
    category: 'Microcontrollers',
    defaultFileName: 'sketch.ino',
    language: 'cpp',
    tags: ['Arduino', 'ATmega328P', 'Starter'],
    starterCode: `// ORI V STUDIO — Arduino Uno Starter Sketch
// Hardware Designer & Deterministic Electrical Validation Active (Sprint 02)

const int STATUS_LED_PIN = 13;
const unsigned long INTERVAL_MS = 500;

void setup() {
  pinMode(STATUS_LED_PIN, OUTPUT);
  Serial.begin(115200);
  Serial.println("ORI V STUDIO: Arduino Uno initialized.");
}

void loop() {
  digitalWrite(STATUS_LED_PIN, HIGH);
  delay(INTERVAL_MS);
  digitalWrite(STATUS_LED_PIN, LOW);
  delay(INTERVAL_MS);
}
`,
    defaultNodes: [
      {
        instanceId: 'node-uno-1',
        componentId: 'mcu-arduino-uno',
        label: 'Arduino Uno R3',
        category: 'Microcontrollers',
        x: 48,
        y: 72,
        rotation: 0,
        pins: ['5V', 'GND_TOP', 'D13', 'A4', 'A5'],
        properties: { boardVariantId: 'arduino-uno-r3' },
      },
      {
        instanceId: 'node-res-1',
        componentId: 'passive-resistor-220',
        label: '220Ω Resistor',
        category: 'Power & Passives',
        x: 456,
        y: 96,
        rotation: 0,
        pins: ['T1', 'T2'],
        properties: { resistanceOhms: 220 },
      },
      {
        instanceId: 'node-led-1',
        componentId: 'passive-led-5mm',
        label: 'Status LED (D13)',
        category: 'Power & Passives',
        x: 612,
        y: 84,
        rotation: 0,
        pins: ['ANODE', 'CATHODE'],
        properties: { ledColor: 'green' },
      },
    ],
    defaultWires: [
      {
        id: 'wire-uno-res-1',
        fromInstanceId: 'node-uno-1',
        fromPin: 'D13',
        toInstanceId: 'node-res-1',
        toPin: 'T1',
        color: '#22C55E',
        signalType: 'digital',
      },
      {
        id: 'wire-res-led-1',
        fromInstanceId: 'node-res-1',
        fromPin: 'T2',
        toInstanceId: 'node-led-1',
        toPin: 'ANODE',
        color: '#EAB308',
        signalType: 'signal',
      },
      {
        id: 'wire-uno-led-gnd',
        fromInstanceId: 'node-uno-1',
        fromPin: 'GND_TOP',
        toInstanceId: 'node-led-1',
        toPin: 'CATHODE',
        color: '#1E293B',
        signalType: 'ground',
      },
    ],
  },
  {
    id: ProjectTemplateId.ESP32_STARTER,
    title: 'ESP32 Starter',
    subtitle: 'ESP32 DevKit V1 paired with an I2C OLED display and Wi-Fi telemetry scaffold.',
    board: TargetBoard.ESP32_DEVKIT,
    category: 'IoT',
    defaultFileName: 'main.cpp',
    language: 'cpp',
    tags: ['ESP32', 'Wi-Fi', 'I2C', 'OLED'],
    starterCode: `// ORI V STUDIO — ESP32 DevKit V1 IoT Telemetry Scaffold
#include <Arduino.h>
#include <Wire.h>

constexpr uint8_t I2C_SDA = 21;
constexpr uint8_t I2C_SCL = 22;
constexpr uint8_t STATUS_GPIO = 2;

void setup() {
  Serial.begin(115200);
  pinMode(STATUS_GPIO, OUTPUT);
  Wire.begin(I2C_SDA, I2C_SCL);

  Serial.println("ESP32 I2C bus configured on GPIO21/GPIO22.");
}

void loop() {
  digitalWrite(STATUS_GPIO, !digitalRead(STATUS_GPIO));
  delay(1000);
}
`,
    defaultNodes: [
      {
        instanceId: 'node-esp32-1',
        componentId: 'mcu-esp32-devkit',
        label: 'ESP32 DevKit V1',
        category: 'Microcontrollers',
        x: 60,
        y: 96,
        rotation: 0,
        pins: ['3V3', 'GND_2', 'GPIO21', 'GPIO22'],
        properties: { boardVariantId: 'esp32-devkit-v1' },
      },
      {
        instanceId: 'node-oled-1',
        componentId: 'display-ssd1306',
        label: 'SSD1306 OLED 128x64',
        category: 'Displays',
        x: 420,
        y: 96,
        rotation: 0,
        pins: ['VCC', 'GND', 'SCL', 'SDA'],
      },
    ],
    defaultWires: [
      {
        id: 'wire-esp-vcc',
        fromInstanceId: 'node-esp32-1',
        fromPin: '3V3',
        toInstanceId: 'node-oled-1',
        toPin: 'VCC',
        color: '#EF4444',
        signalType: 'power',
      },
      {
        id: 'wire-esp-gnd',
        fromInstanceId: 'node-esp32-1',
        fromPin: 'GND_2',
        toInstanceId: 'node-oled-1',
        toPin: 'GND',
        color: '#1E293B',
        signalType: 'ground',
      },
      {
        id: 'wire-esp-sda',
        fromInstanceId: 'node-esp32-1',
        fromPin: 'GPIO21',
        toInstanceId: 'node-oled-1',
        toPin: 'SDA',
        color: '#3B82F6',
        signalType: 'communication',
      },
      {
        id: 'wire-esp-scl',
        fromInstanceId: 'node-esp32-1',
        fromPin: 'GPIO22',
        toInstanceId: 'node-oled-1',
        toPin: 'SCL',
        color: '#EAB308',
        signalType: 'signal',
      },
    ],
  },
  {
    id: ProjectTemplateId.ROBOTICS,
    title: 'Robotics Project',
    subtitle: 'Differential drive rover controller with L298N motor driver and HC-SR04 rangefinder.',
    board: TargetBoard.ARDUINO_UNO,
    category: 'Robotics',
    defaultFileName: 'rover_controller.cpp',
    language: 'cpp',
    tags: ['Robotics', 'L298N', 'Ultrasonic', 'PWM'],
    starterCode: `// ORI V STUDIO — Autonomous Obstacle-Avoidance Rover
#include <Arduino.h>

constexpr int TRIG_PIN = 9;
constexpr int ECHO_PIN = 10;
constexpr int MOTOR_ENA = 5;
constexpr int MOTOR_ENB = 6;
constexpr float STOP_DISTANCE_CM = 22.0f;

float readDistanceCm() {
  digitalWrite(TRIG_PIN, LOW);
  delayMicroseconds(2);
  digitalWrite(TRIG_PIN, HIGH);
  delayMicroseconds(10);
  digitalWrite(TRIG_PIN, LOW);
  long duration = pulseIn(ECHO_PIN, HIGH, 25000);
  return (duration * 0.0343f) / 2.0f;
}

void setup() {
  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);
  pinMode(MOTOR_ENA, OUTPUT);
  pinMode(MOTOR_ENB, OUTPUT);
  Serial.begin(115200);
}

void loop() {
  float distance = readDistanceCm();
  if (distance > 0 && distance < STOP_DISTANCE_CM) {
    analogWrite(MOTOR_ENA, 0);
    analogWrite(MOTOR_ENB, 0);
  } else {
    analogWrite(MOTOR_ENA, 180);
    analogWrite(MOTOR_ENB, 180);
  }
  delay(80);
}
`,
    defaultNodes: [
      {
        instanceId: 'node-rover-mcu',
        componentId: 'mcu-arduino-uno',
        label: 'Arduino Uno R3',
        category: 'Microcontrollers',
        x: 48,
        y: 84,
        rotation: 0,
        pins: ['5V', 'GND_1', 'D5', 'D6', 'D9', 'D10'],
        properties: { boardVariantId: 'arduino-uno-r3' },
      },
      {
        instanceId: 'node-rover-driver',
        componentId: 'actuator-l298n',
        label: 'L298N Motor Driver',
        category: 'Actuators',
        x: 468,
        y: 36,
        rotation: 0,
        pins: ['12V', 'GND', 'ENA', 'ENB'],
      },
      {
        instanceId: 'node-rover-sonar',
        componentId: 'sensor-hcsr04',
        label: 'HC-SR04 Ultrasonic',
        category: 'Sensors',
        x: 468,
        y: 300,
        rotation: 0,
        pins: ['VCC', 'TRIG', 'ECHO', 'GND'],
      },
    ],
    defaultWires: [
      {
        id: 'wire-rover-pwm',
        fromInstanceId: 'node-rover-mcu',
        fromPin: 'D5',
        toInstanceId: 'node-rover-driver',
        toPin: 'ENA',
        color: '#EAB308',
        signalType: 'signal',
      },
      {
        id: 'wire-rover-trig',
        fromInstanceId: 'node-rover-mcu',
        fromPin: 'D9',
        toInstanceId: 'node-rover-sonar',
        toPin: 'TRIG',
        color: '#22C55E',
        signalType: 'digital',
      },
      {
        id: 'wire-rover-echo',
        fromInstanceId: 'node-rover-mcu',
        fromPin: 'D10',
        toInstanceId: 'node-rover-sonar',
        toPin: 'ECHO',
        color: '#3B82F6',
        signalType: 'communication',
      },
      {
        id: 'wire-rover-vcc',
        fromInstanceId: 'node-rover-mcu',
        fromPin: '5V',
        toInstanceId: 'node-rover-sonar',
        toPin: 'VCC',
        color: '#EF4444',
        signalType: 'power',
      },
      {
        id: 'wire-rover-gnd',
        fromInstanceId: 'node-rover-mcu',
        fromPin: 'GND_1',
        toInstanceId: 'node-rover-sonar',
        toPin: 'GND',
        color: '#1E293B',
        signalType: 'ground',
      },
    ],
  },
  {
    id: ProjectTemplateId.SENSOR,
    title: 'Sensor Project',
    subtitle: 'BME280 environmental station sampling temperature, humidity, and barometric pressure.',
    board: TargetBoard.ESP32_DEVKIT,
    category: 'Sensors',
    defaultFileName: 'env_telemetry.cpp',
    language: 'cpp',
    tags: ['BME280', 'I2C', 'Telemetry', 'ESP32'],
    starterCode: `// ORI V STUDIO — Environmental Telemetry Station (BME280 + OLED)
#include <Arduino.h>
#include <Wire.h>

struct TelemetrySample {
  float temperatureC;
  float humidityPct;
  float pressureHpa;
};

void setup() {
  Serial.begin(115200);
  Wire.begin(21, 22);
  Serial.println("Environmental station scaffold ready.");
}

void loop() {
  // Replace with BME280 driver readout once firmware runner is active
  delay(2000);
}
`,
    defaultNodes: [
      {
        instanceId: 'node-env-esp',
        componentId: 'mcu-esp32-devkit',
        label: 'ESP32 DevKit V1',
        category: 'Microcontrollers',
        x: 48,
        y: 120,
        rotation: 0,
        pins: ['3V3', 'GND_2', 'GPIO21', 'GPIO22'],
        properties: { boardVariantId: 'esp32-devkit-v1' },
      },
      {
        instanceId: 'node-env-bme',
        componentId: 'sensor-bme280',
        label: 'BME280 Sensor',
        category: 'Sensors',
        x: 420,
        y: 48,
        rotation: 0,
        pins: ['VIN', 'GND', 'SCL', 'SDA'],
      },
      {
        instanceId: 'node-env-oled',
        componentId: 'display-ssd1306',
        label: 'SSD1306 OLED',
        category: 'Displays',
        x: 420,
        y: 192,
        rotation: 0,
        pins: ['VCC', 'GND', 'SCL', 'SDA'],
      },
    ],
    defaultWires: [
      {
        id: 'wire-env-bme-pwr',
        fromInstanceId: 'node-env-esp',
        fromPin: '3V3',
        toInstanceId: 'node-env-bme',
        toPin: 'VIN',
        color: '#EF4444',
        signalType: 'power',
      },
      {
        id: 'wire-env-bme-gnd',
        fromInstanceId: 'node-env-esp',
        fromPin: 'GND_2',
        toInstanceId: 'node-env-bme',
        toPin: 'GND',
        color: '#1E293B',
        signalType: 'ground',
      },
      {
        id: 'wire-env-bme-sda',
        fromInstanceId: 'node-env-esp',
        fromPin: 'GPIO21',
        toInstanceId: 'node-env-bme',
        toPin: 'SDA',
        color: '#3B82F6',
        signalType: 'communication',
      },
      {
        id: 'wire-env-bme-scl',
        fromInstanceId: 'node-env-esp',
        fromPin: 'GPIO22',
        toInstanceId: 'node-env-bme',
        toPin: 'SCL',
        color: '#EAB308',
        signalType: 'signal',
      },
      {
        id: 'wire-env-oled-pwr',
        fromInstanceId: 'node-env-esp',
        fromPin: '3V3',
        toInstanceId: 'node-env-oled',
        toPin: 'VCC',
        color: '#EF4444',
        signalType: 'power',
      },
      {
        id: 'wire-env-oled-gnd',
        fromInstanceId: 'node-env-esp',
        fromPin: 'GND_2',
        toInstanceId: 'node-env-oled',
        toPin: 'GND',
        color: '#1E293B',
        signalType: 'ground',
      },
      {
        id: 'wire-env-oled-sda',
        fromInstanceId: 'node-env-esp',
        fromPin: 'GPIO21',
        toInstanceId: 'node-env-oled',
        toPin: 'SDA',
        color: '#3B82F6',
        signalType: 'communication',
      },
      {
        id: 'wire-env-oled-scl',
        fromInstanceId: 'node-env-esp',
        fromPin: 'GPIO22',
        toInstanceId: 'node-env-oled',
        toPin: 'SCL',
        color: '#EAB308',
        signalType: 'signal',
      },
    ],
  },
];

export function getTemplateById(id: ProjectTemplateId): ProjectTemplateDefinition {
  return PROJECT_TEMPLATES.find((t) => t.id === id) ?? PROJECT_TEMPLATES[0];
}

export const INITIAL_DEMO_PROJECTS: ProjectRecord[] = [
  {
    id: 'demo-esp32-env-node',
    projectId: 'demo-esp32-env-node',
    name: 'ESP32 Environmental Telemetry Node',
    description: 'I2C sensor station combining BME280 atmospheric sensing with SSD1306 OLED status output.',
    board: TargetBoard.ESP32_DEVKIT,
    templateId: ProjectTemplateId.SENSOR,
    visibility: ProjectVisibility.PRIVATE,
    ownerId: 'demo-user-01',
    ownerName: 'Alex Mercer (Demo)',
    createdAt: '2026-12-08T14:20:00.000Z',
    updatedAt: '2026-12-12T18:45:00.000Z',
    files: [
      {
        id: 'file-main',
        name: 'env_telemetry.cpp',
        language: 'cpp',
        content: PROJECT_TEMPLATES[4].starterCode,
      },
      {
        id: 'file-manifest',
        name: 'circuit.json',
        language: 'json',
        content: JSON.stringify(
          {
            board: 'esp32-devkit',
            bus: { i2c: { sda: 21, scl: 22, frequencyHz: 400000 } },
            components: ['mcu-esp32-devkit', 'sensor-bme280', 'display-ssd1306'],
          },
          null,
          2
        ),
      },
    ],
    circuitNodes: PROJECT_TEMPLATES[4].defaultNodes,
    wires: PROJECT_TEMPLATES[4].defaultWires,
    tags: ['ESP32', 'BME280', 'IoT'],
    isDemoData: true,
  },
  {
    id: 'demo-rover-avoidance',
    projectId: 'demo-rover-avoidance',
    name: 'Autonomous Rover Obstacle Controller',
    description: 'Two-wheel differential drive controller using L298N H-Bridge PWM and HC-SR04 ultrasonic scanning.',
    board: TargetBoard.ARDUINO_UNO,
    templateId: ProjectTemplateId.ROBOTICS,
    visibility: ProjectVisibility.PUBLIC,
    ownerId: 'demo-user-01',
    ownerName: 'Alex Mercer (Demo)',
    createdAt: '2026-12-04T09:15:00.000Z',
    updatedAt: '2026-12-11T11:30:00.000Z',
    files: [
      {
        id: 'file-rover',
        name: 'rover_controller.cpp',
        language: 'cpp',
        content: PROJECT_TEMPLATES[3].starterCode,
      },
    ],
    circuitNodes: PROJECT_TEMPLATES[3].defaultNodes,
    wires: PROJECT_TEMPLATES[3].defaultWires,
    tags: ['Robotics', 'Arduino', 'PWM'],
    isDemoData: true,
  },
  {
    id: 'demo-uno-heartbeat',
    projectId: 'demo-uno-heartbeat',
    name: 'ATmega328P GPIO Timing Lab',
    description: 'Introductory microcontroller workspace verifying pin direction registers and UART diagnostics.',
    board: TargetBoard.ARDUINO_UNO,
    templateId: ProjectTemplateId.ARDUINO_STARTER,
    visibility: ProjectVisibility.PRIVATE,
    ownerId: 'demo-user-01',
    ownerName: 'Alex Mercer (Demo)',
    createdAt: '2026-12-01T16:00:00.000Z',
    updatedAt: '2026-12-10T08:10:00.000Z',
    files: [
      {
        id: 'file-sketch',
        name: 'sketch.ino',
        language: 'cpp',
        content: PROJECT_TEMPLATES[1].starterCode,
      },
    ],
    circuitNodes: PROJECT_TEMPLATES[1].defaultNodes,
    wires: PROJECT_TEMPLATES[1].defaultWires,
    tags: ['Arduino', 'Lab 01', 'Starter'],
    isDemoData: true,
  },
];

export const COMMUNITY_SHOWCASE_PROJECTS: CommunityProject[] = [
  {
    id: 'comm-rover-v2',
    title: 'Differential Drive Autonomous Rover',
    author: 'Elena Rostova',
    organization: 'TU Delft Robotics Club',
    board: TargetBoard.ARDUINO_UNO,
    category: 'Robotics',
    description: 'Closed-loop ultrasonic obstacle avoidance chassis with dual L298N speed modulation and emergency stop logic.',
    componentsCount: 6,
    forks: 142,
    updatedAt: '2026-12-11',
    image: '/images/showcase-robotics-rover.jpg',
    templateId: ProjectTemplateId.ROBOTICS,
    starterCode: PROJECT_TEMPLATES[3].starterCode,
    defaultNodes: PROJECT_TEMPLATES[3].defaultNodes,
  },
  {
    id: 'comm-air-quality',
    title: 'Greenhouse Microclimate IoT Node',
    author: 'Kenji Takahashi',
    organization: 'Kyoto Precision Labs',
    board: TargetBoard.ESP32_DEVKIT,
    category: 'IoT Telemetry',
    description: 'Low-power ESP32 environmental node sampling BME280 metrics with local OLED readout and JSON telemetry framing.',
    componentsCount: 5,
    forks: 218,
    updatedAt: '2026-12-10',
    image: '/images/showcase-iot-sensor.jpg',
    templateId: ProjectTemplateId.SENSOR,
    starterCode: PROJECT_TEMPLATES[4].starterCode,
    defaultNodes: PROJECT_TEMPLATES[4].defaultNodes,
  },
  {
    id: 'comm-imu-gimbal',
    title: '2-Axis IMU Stabilized Sensor Turret',
    author: 'Marcus Lindqvist',
    organization: 'Nordic Mechatronics',
    board: TargetBoard.ESP32_DEVKIT,
    category: 'Embedded Systems',
    description: 'Complementary filter reading MPU-6050 pitch/roll angles to drive SG90 micro servos at 50 Hz.',
    componentsCount: 4,
    forks: 89,
    updatedAt: '2026-12-09',
    templateId: ProjectTemplateId.ESP32_STARTER,
    starterCode: PROJECT_TEMPLATES[2].starterCode,
    defaultNodes: PROJECT_TEMPLATES[2].defaultNodes,
  },
  {
    id: 'comm-pico-pio',
    title: 'RP2040 PIO Logic Pulse Generator',
    author: 'Priya Nair',
    organization: 'Embedded Systems Guild',
    board: TargetBoard.RASPBERRY_PI_PICO,
    category: 'Sensors',
    description: 'Deterministic pulse width generator using RP2040 state machines for bench testing digital sensors.',
    componentsCount: 3,
    forks: 64,
    updatedAt: '2026-12-06',
    templateId: ProjectTemplateId.BLANK,
    starterCode: PROJECT_TEMPLATES[0].starterCode,
    defaultNodes: PROJECT_TEMPLATES[0].defaultNodes,
  },
];

export const LEARNING_MODULES: LearningModule[] = [
  {
    id: 'learn-gpio-basics',
    title: 'Digital I/O, Pull-Up Resistors & Debouncing',
    track: 'Electronics',
    level: 'Beginner',
    durationMinutes: 35,
    lessonsCount: 5,
    summary: 'Understand voltage levels, current limiting for LEDs, and clean mechanical switch interfacing on 5V and 3.3V boards.',
    recommendedTemplate: ProjectTemplateId.ARDUINO_STARTER,
  },
  {
    id: 'learn-i2c-sensors',
    title: 'Interfacing I2C Environmental Sensors on ESP32',
    track: 'IoT',
    level: 'Intermediate',
    durationMinutes: 50,
    lessonsCount: 6,
    summary: 'Wire SDA/SCL buses with proper pull-up considerations, scan device addresses, and structure telemetry frames.',
    recommendedTemplate: ProjectTemplateId.SENSOR,
  },
  {
    id: 'learn-hbridge-pwm',
    title: 'DC Motor Control with Dual H-Bridge Drivers',
    track: 'Robotics',
    level: 'Intermediate',
    durationMinutes: 60,
    lessonsCount: 7,
    summary: 'Separate logic and motor power rails, configure PWM duty cycles, and integrate HC-SR04 collision braking.',
    recommendedTemplate: ProjectTemplateId.ROBOTICS,
  },
  {
    id: 'learn-firmware-arch',
    title: 'Non-Blocking State Machines for Microcontrollers',
    track: 'Microcontrollers',
    level: 'Advanced',
    durationMinutes: 45,
    lessonsCount: 4,
    summary: 'Replace blocking delay() loops with deterministic millisecond schedulers suitable for real-time hardware control.',
    recommendedTemplate: ProjectTemplateId.ESP32_STARTER,
  },
];

export const CLASSROOM_COHORTS: ClassroomCohort[] = [
  {
    id: 'cohort-ee204',
    name: 'Embedded Systems & Microcontroller Lab',
    courseCode: 'EE-204',
    instructor: 'Dr. Hannah Brooks',
    term: 'Fall 2026',
    studentCount: 42,
    activeLab: 'Lab 03: I2C Sensor Bus & OLED Diagnostics',
    nextDeadline: 'Dec 18, 2026',
    board: TargetBoard.ESP32_DEVKIT,
  },
  {
    id: 'cohort-me310',
    name: 'Autonomous Robotics Prototyping',
    courseCode: 'ME-310',
    instructor: 'Prof. David Chen',
    term: 'Fall 2026',
    studentCount: 28,
    activeLab: 'Lab 05: Ultrasonic Avoidance & PWM Drive',
    nextDeadline: 'Dec 21, 2026',
    board: TargetBoard.ARDUINO_UNO,
  },
];
