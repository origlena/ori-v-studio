import { getInteractiveInputsForComponent } from '../peripherals/peripheral-models';
import type { InteractiveInputSpec } from '../peripherals/peripheral-types';
import type { SimulationAccuracyTier } from '../core/types';

export interface VirtualDeviceDescriptor {
  componentId: string;
  displayName: string;
  accuracy: SimulationAccuracyTier;
  interactiveInputs: InteractiveInputSpec[];
  notes: string;
}

export const VIRTUAL_DEVICE_REGISTRY: Record<string, VirtualDeviceDescriptor> = {
  'passive-led-5mm': {
    componentId: 'passive-led-5mm',
    displayName: '5mm Indicator LED',
    accuracy: 'virtual-peripheral-behavior',
    interactiveInputs: [],
    notes: 'Renders live brightness proportional to forward voltage and PWM duty cycle.',
  },
  'passive-rgb-led': {
    componentId: 'passive-rgb-led',
    displayName: 'Common-Cathode RGB LED',
    accuracy: 'virtual-peripheral-behavior',
    interactiveInputs: [],
    notes: 'Mixes R/G/B channels from connected digital/PWM pins.',
  },
  'passive-pushbutton': {
    componentId: 'passive-pushbutton',
    displayName: '6mm Tactile Pushbutton',
    accuracy: 'virtual-peripheral-behavior',
    interactiveInputs: getInteractiveInputsForComponent('passive-pushbutton'),
    notes: 'Momentary switch bridging 1A–2A when held down.',
  },
  'passive-toggle-switch': {
    componentId: 'passive-toggle-switch',
    displayName: 'SPDT Toggle Switch',
    accuracy: 'virtual-peripheral-behavior',
    interactiveInputs: getInteractiveInputsForComponent('passive-toggle-switch'),
    notes: 'Latching switch connecting COM to NO (ON) or NC (OFF).',
  },
  'passive-potentiometer': {
    componentId: 'passive-potentiometer',
    displayName: '10kΩ Rotary Potentiometer',
    accuracy: 'virtual-peripheral-behavior',
    interactiveInputs: getInteractiveInputsForComponent('passive-potentiometer'),
    notes: 'Drives analog wiper voltage (0..VCC) into MCU ADC inputs.',
  },
  'actuator-buzzer': {
    componentId: 'actuator-buzzer',
    displayName: 'Piezo Buzzer',
    accuracy: 'approximate-simulation',
    interactiveInputs: [],
    notes: 'Estimates tone frequency from GPIO toggle rate / PWM duty.',
  },
  'actuator-sg90': {
    componentId: 'actuator-sg90',
    displayName: 'SG90 Micro Servo',
    accuracy: 'approximate-simulation',
    interactiveInputs: [],
    notes: 'Maps PWM duty/pulse onto 0–180° horn position.',
  },
  'actuator-dc-motor': {
    componentId: 'actuator-dc-motor',
    displayName: 'DC Geared Motor',
    accuracy: 'approximate-simulation',
    interactiveInputs: [],
    notes: 'Approximates CW/CCW direction and duty speed.',
  },
  'actuator-l298n': {
    componentId: 'actuator-l298n',
    displayName: 'L298N Dual H-Bridge',
    accuracy: 'approximate-simulation',
    interactiveInputs: [],
    notes: 'Decodes IN1/IN2/ENA logic states.',
  },
  'display-lcd1602': {
    componentId: 'display-lcd1602',
    displayName: 'LCD 16×2 (HD44780 4-bit)',
    accuracy: 'virtual-peripheral-behavior',
    interactiveInputs: [],
    notes: 'Decodes 4-bit RS/E/D4-D7 writes into a 16×2 character display buffer.',
  },
  'display-lcd1602-i2c': {
    componentId: 'display-lcd1602-i2c',
    displayName: 'I2C LCD 16×2 (0x27)',
    accuracy: 'virtual-peripheral-behavior',
    interactiveInputs: [],
    notes: 'Tracks I2C power and bus readiness at 0x27.',
  },
  'display-ssd1306': {
    componentId: 'display-ssd1306',
    displayName: 'SSD1306 128×64 OLED (0x3C)',
    accuracy: 'virtual-peripheral-behavior',
    interactiveInputs: [],
    notes: 'Tracks I2C power and bus readiness at 0x3C.',
  },
  'sensor-hcsr04': {
    componentId: 'sensor-hcsr04',
    displayName: 'HC-SR04 Ultrasonic Sensor',
    accuracy: 'virtual-peripheral-behavior',
    interactiveInputs: getInteractiveInputsForComponent('sensor-hcsr04'),
    notes: 'Responds to TRIG rising edge with a timed ECHO pulse (58 µs/cm).',
  },
  'sensor-pir-digital': {
    componentId: 'sensor-pir-digital',
    displayName: 'HC-SR501 PIR Motion Sensor',
    accuracy: 'virtual-peripheral-behavior',
    interactiveInputs: getInteractiveInputsForComponent('sensor-pir-digital'),
    notes: 'Drives digital HIGH/LOW on OUT when motion is toggled.',
  },
  'sensor-ldr-analog': {
    componentId: 'sensor-ldr-analog',
    displayName: 'Analog Light Sensor (LDR)',
    accuracy: 'virtual-peripheral-behavior',
    interactiveInputs: getInteractiveInputsForComponent('sensor-ldr-analog'),
    notes: 'Drives analog voltage on AO proportional to ambient light %.',
  },
  'power-supply-rail': {
    componentId: 'power-supply-rail',
    displayName: 'Bench Power Supply',
    accuracy: 'virtual-peripheral-behavior',
    interactiveInputs: getInteractiveInputsForComponent('power-supply-rail'),
    notes: 'Provides configurable virtual DC rail voltage (1.8V–12V).',
  },
};

export function getVirtualDeviceDescriptor(componentId: string): VirtualDeviceDescriptor | undefined {
  return VIRTUAL_DEVICE_REGISTRY[componentId];
}
