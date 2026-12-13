#!/usr/bin/env python3
"""
Run the bridge on a simulated arm instead of a serial port.

    <venv>/bin/python tests/fixtures/bridge_with_fake_bus.py

Replaces `rustypot.Bus` - the Rust object that owns the serial port - with a
Python one that keeps six STS3215s in memory, and then runs the real bridge
on the real `lerobot.motors.SerialMotorsBus`. Everything above the port is
exercised as it would be on hardware: LeRobot's register names are resolved
against rustypot's real STS3215 definition, sign-magnitude values arrive
decoded, EEPROM writes are dropped while the lock is closed, and a motor moves
towards its goal at a finite speed until it meets a hard stop - which is what
the motion test and auto-calibration need to have anything to find.

tests/bridge.test.ts drives it over the bridge's own JSON-RPC protocol. It is
also a fair way to try the Configure panel's motor functions without an arm:
with the app's venv on lerobot>=0.7, `LEROBOT_GUI_BRIDGE=<this file> npm run dev`
runs it in place of the bridge, and the simulated arm answers on any port name.
Needs lerobot>=0.7 with the feetech extra (for rustypot's definitions); nothing
else.
"""

from __future__ import annotations

import runpy
import sys
import threading
import time
from pathlib import Path

import rustypot

STS3215 = rustypot.find_model("sts3215")[1]
# Encoder ticks per second a motor travels at under torque.
MOTOR_SPEED = 4000.0
# Feetech STS memory map: addresses below Torque_Enable (40) are EEPROM.
EEPROM_END = 40

LOCK = threading.RLock()


def _addr(name: str) -> int:
    register = STS3215.register(name.lower())
    if register is None:
        raise ValueError(f"STS3215 has no register '{name}'")
    return register.addr


class FakeMotor:
    """One servo: a register file keyed by address, plus the physics of a joint."""

    def __init__(self, motor_id: int, stop_min: int, stop_max: int, position: int, baudrate: int) -> None:
        self.baudrate = baudrate
        self.stop_min, self.stop_max = stop_min, stop_max
        self.pos = float(position)
        self._t = time.monotonic()
        self.regs: dict[int, int] = {}
        for name, value in {
            "firmware_major_version": 3,
            "firmware_minor_version": 9,
            "model_number": 777,
            "id": motor_id,
            "baud_rate": STS3215.baudrates[baudrate],
            "return_delay_time": 250,
            "min_position_limit": 0,
            "max_position_limit": 4095,
            "phase": 0x10,
            "homing_offset": 0,
            "operating_mode": 0,
            "torque_enable": 0,
            "acceleration": 0,
            "goal_position": position,
            "lock": 1,
            "present_position": position,
            "present_velocity": 0,
            "present_load": -120,
            "present_voltage": 121,
            "present_temperature": 35,
            "status": 0,
            "moving": 0,
            "present_current": 3,
            "maximum_acceleration": 0,
        }.items():
            self.regs[_addr(name)] = value

    def step(self) -> None:
        """Advance the joint towards its goal by however long has passed."""
        now = time.monotonic()
        dt, self._t = now - self._t, now
        goal_addr, pos_addr = _addr("goal_position"), _addr("present_position")
        if not self.regs[_addr("torque_enable")]:
            self.regs[_addr("moving")] = 0
            return
        lo = max(self.stop_min, self.regs[_addr("min_position_limit")])
        hi = min(self.stop_max, self.regs[_addr("max_position_limit")])
        goal = max(lo, min(hi, self.regs[goal_addr]))
        delta = goal - self.pos
        travel = MOTOR_SPEED * dt
        if abs(delta) <= travel:
            self.pos = float(goal)
        else:
            self.pos += travel if delta > 0 else -travel
        self.regs[pos_addr] = int(round(self.pos))
        self.regs[_addr("moving")] = int(self.regs[pos_addr] != goal)

    def read(self, name: str) -> int:
        self.step()
        return self.regs.get(_addr(name), 0)

    def write(self, name: str, value: int) -> None:
        addr = _addr(name)
        # The lock guards the EEPROM: a locked write is silently dropped, which is
        # what a real servo does (its status only carries alarms, never a refusal).
        if addr < EEPROM_END and self.regs[_addr("lock")]:
            return
        self.regs[addr] = int(value)


# The arm, shared by every Bus the bridge opens on the port: six motors at the
# default rate, mid-travel, with calibrated limits narrower than their hard
# stops - plus a stray seventh at another rate for the baud-rate scan to find.
MOTORS: dict[int, FakeMotor] = {}


def reset_arm() -> None:
    MOTORS.clear()
    for motor_id, (stop_min, stop_max, lim_min, lim_max) in {
        1: (700, 3400, 900, 3200),
        2: (800, 3300, 1000, 3100),
        3: (900, 3200, 1100, 3000),
        4: (600, 3500, 800, 3300),
        5: (0, 4095, 0, 4095),
        6: (1900, 3300, 2000, 3200),
    }.items():
        motor = FakeMotor(motor_id, stop_min, stop_max, (lim_min + lim_max) // 2, 1_000_000)
        motor.regs[_addr("min_position_limit")] = lim_min
        motor.regs[_addr("max_position_limit")] = lim_max
        MOTORS[motor_id] = motor
    MOTORS[7] = FakeMotor(7, 0, 4095, 2048, 115_200)


class FakeBus:
    """The subset of rustypot.Bus that SerialMotorsBus calls."""

    def __init__(self, port: str, baudrate: int, timeout: float, definitions: dict) -> None:
        self.port = port
        self.baudrate = baudrate
        self.timeout = timeout
        self.definitions = dict(definitions)
        self._open = True

    # -- plumbing ------------------------------------------------------------

    def _motor(self, motor_id: int) -> FakeMotor:
        if not self._open:
            raise RuntimeError("bus is closed")
        motor = MOTORS.get(motor_id)
        if motor is None or motor.baudrate != self.baudrate:
            # What rustypot raises when nothing answers: a transport error.
            raise RuntimeError(f"[fake bus] no status packet from motor ID {motor_id}")
        return motor

    @property
    def is_open(self) -> bool:
        return self._open

    def close(self) -> None:
        self._open = False

    def set_baudrate(self, baudrate: int) -> None:
        self.baudrate = baudrate

    def set_timeout(self, timeout: float) -> None:
        self.timeout = timeout

    # -- registers -----------------------------------------------------------

    def read_register_with_error(self, motor_id: int, name: str, retries: int = 0):
        with LOCK:
            return self._motor(motor_id).read(name), 0

    def write_register_with_error(self, motor_id: int, name: str, value: int, retries: int = 0) -> int:
        with LOCK:
            self._motor(motor_id).write(name, value)
            return 0

    def sync_read_register_with_error(self, ids: list[int], name: str, retries: int = 0):
        with LOCK:
            return [(self._motor(i).read(name), 0) for i in ids]

    def sync_write_register(self, ids: list[int], name: str, values: list[int], retries: int = 0) -> None:
        # Nothing answers a sync write, so an absent motor is simply not heard from.
        with LOCK:
            for motor_id, value in zip(ids, values, strict=True):
                motor = MOTORS.get(motor_id)
                if motor is not None and motor.baudrate == self.baudrate:
                    motor.write(name, value)

    def set_torque(self, ids: list[int], enabled: bool, retries: int = 0) -> dict[int, str]:
        failed: dict[int, str] = {}
        with LOCK:
            for motor_id in ids:
                try:
                    motor = self._motor(motor_id)
                except RuntimeError as exc:
                    failed[motor_id] = str(exc)
                    continue
                motor.step()
                motor.regs[_addr("torque_enable")] = int(enabled)
                # LeRobot's convention: the Feetech lock follows the torque.
                motor.regs[_addr("lock")] = int(enabled)
        return failed

    # -- discovery and identity ---------------------------------------------

    def _answering(self, ids: list[int] | None) -> dict[int, int]:
        return {
            motor_id: motor.regs[_addr("model_number")]
            for motor_id, motor in sorted(MOTORS.items())
            if motor.baudrate == self.baudrate and (ids is None or motor_id in ids)
        }

    def broadcast_scan(self, definition, ids: list[int] | None = None) -> dict[int, int]:
        with LOCK:
            return self._answering(ids)

    def scan(self, definition, ids: list[int] | None = None) -> dict[int, int]:
        with LOCK:
            return self._answering(ids)

    def change_id(self, definition, motor_id: int, new_id: int) -> None:
        with LOCK:
            motor = self._motor(motor_id)
            motor.regs[_addr("torque_enable")] = 0
            motor.regs[_addr("lock")] = 0
            motor.write("id", new_id)
            if new_id != motor_id:
                del MOTORS[motor_id]
                MOTORS[new_id] = motor

    def change_baudrate(self, definition, motor_id: int, baudrate: int) -> None:
        with LOCK:
            motor = self._motor(motor_id)
            motor.regs[_addr("torque_enable")] = 0
            motor.regs[_addr("lock")] = 0
            motor.write("baud_rate", definition.baudrates[baudrate])
            motor.baudrate = baudrate


def install() -> None:
    """Put the fake in place of rustypot.Bus for the rest of this interpreter."""
    rustypot.Bus = FakeBus
    reset_arm()


BRIDGE = Path(__file__).resolve().parents[2] / "resources" / "bridge" / "lerobot_gui_bridge.py"

if __name__ == "__main__":
    install()
    sys.argv = [str(BRIDGE)]
    runpy.run_path(str(BRIDGE), run_name="__main__")
