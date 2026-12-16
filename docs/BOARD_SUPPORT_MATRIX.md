# Hardware Board & Peripheral Support Matrix

## 1. Microcontroller Targets

| Board | MCU & Architecture | Logic Level | Electrical DRC & Pinout | Local Runtime Compile (`arduino-cli`) | Server Compile Target | Browser Simulation Engine |
|---|---|---|---|---|---|---|
| Arduino Uno R3 | ATmega328P (AVR 8-bit, 16 MHz) | 5.0V | Verified | `arduino:avr:uno` | Yes | `REAL_INSTRUCTION_EMULATION` (`avr8js`) |
| Arduino Nano V3 | ATmega328P TQFP-32 (16 MHz) | 5.0V | Verified | `arduino:avr:nano` | Yes | `REAL_INSTRUCTION_EMULATION` (`avr8js`) |
| Arduino Mega 2560 | ATmega2560 (AVR 8-bit, 16 MHz) | 5.0V | Verified | `arduino:avr:mega` | Yes | `REAL_INSTRUCTION_EMULATION` (`avr8js`) |
| ESP32 DevKit V1 | ESP-WROOM-32 (Xtensa LX6) | 3.3V | Verified | `esp32:esp32:esp32` | Yes | `COMPILE_AND_VALIDATE_ONLY` |
| ESP8266 NodeMCU | ESP-12E (Tensilica L106) | 3.3V | Verified | `esp8266:esp8266:nodemcuv2` | Local Runtime | `COMPILE_AND_VALIDATE_ONLY` |
| Raspberry Pi Pico | RP2040 (Dual ARM Cortex-M0+) | 3.3V | Verified | `rp2040:rp2040:rpipico` | Local Runtime | `COMPILE_AND_VALIDATE_ONLY` |

## 2. Simulated Peripherals & Interactive Components

- **Breadboard 400-pt**: Top/bottom power rails + 30×10 terminal strip electrical continuity.
- **5mm LED & Common-Cathode RGB LED**: Brightness & RGB intensity driven by wired GPIO/PWM duty cycle + ground verification.
- **220Ω Resistor**: Series current limiting + electrical continuity propagation.
- **Tactile Pushbutton**: Live interactive press/hold + internal 1A↔1B / 2A↔2B bridging with `INPUT_PULLUP` & external pull-down detection.
- **10kΩ Potentiometer**: Live 0–100% wiper ratio mapped to `AVRADC` 10-bit analog channels (`A0`–`A5`).
- **Piezo Buzzer**: Toggle frequency & active state visualization.
- **SG90 Micro Servo & L298N Dual H-Bridge**: PWM duty-to-angle (`0°–180°`) and directional motor visualization.
- **HC-SR04 Ultrasonic Sensor**: Real-time `TRIG` falling-edge detection generating `ECHO` pulse duration (`58 µs/cm`).
- **SSD1306 128×64 OLED (`0x3C`)**: Live TWI/I2C command/GDDRAM rendering directly on the SVG OLED screen.
- **LCD 1602 PCF8574 (`0x27`)**: 4-bit HD44780 nibble decoding and 16×2 character rendering + backlight state.
- **BME280 Environmental Sensor (`0x76`)**: I2C chip ID (`0x60`) and temperature register emulation.
