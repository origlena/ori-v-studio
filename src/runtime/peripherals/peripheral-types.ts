import type { SimulationAccuracyTier } from '../core/types';

export interface InteractiveInputSpec {
  key: string;
  label: string;
  kind: 'boolean' | 'momentary' | 'range';
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  defaultValue: boolean | number;
}

export interface EvaluatedPeripheralState {
  instanceId: string;
  componentId: string;
  label: string;
  accuracy: SimulationAccuracyTier;
  powered: boolean;
  active: boolean;
  summary: string;
  inputs: Record<string, boolean | number | string>;
  outputs: {
    brightness?: number; // 0..1
    rgb?: [number, number, number];
    angleDeg?: number; // 0..180
    motorDirection?: 'CW' | 'CCW' | 'BRAKE' | 'COAST';
    motorSpeedPct?: number; // 0..100
    buzzerHz?: number;
    lcdLines?: [string, string];
    oledStatus?: string;
    voltage?: number;
    echoActive?: boolean;
  };
  diagnostics: string[];
}
