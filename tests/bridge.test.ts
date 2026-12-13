import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { MOTOR_NAMES } from '../src/shared/devices'

/**
 * The Python sidecar, driven over its own JSON-RPC protocol on a simulated arm.
 *
 * Needs a Python with lerobot>=0.7 and the feetech extra, named by
 * BRIDGE_PYTHON (the same convention as SMOKE_VENV for the smoke test), and is
 * skipped otherwise. tests/fixtures/bridge_with_fake_bus.py swaps the serial
 * port out from under rustypot and keeps six STS3215s in memory, so the bridge
 * and LeRobot's own SerialMotorsBus run unmodified: every register name,
 * sign-magnitude decode, torque/lock dance and private attribute the bridge
 * leans on is exercised against the installed release, without an arm.
 *
 *   BRIDGE_PYTHON=/path/to/venv/bin/python npm run test -- bridge
 */
const PYTHON = process.env.BRIDGE_PYTHON
const FIXTURE = resolve(__dirname, 'fixtures', 'bridge_with_fake_bus.py')
const PORT = '/dev/fake-arm'

type Frame = Record<string, unknown> & { id?: number; type?: string }

class Bridge {
  private proc: ChildProcessWithoutNullStreams
  private nextId = 1
  private pending = new Map<number, (frame: Frame) => void>()
  readonly notifications: Frame[] = []
  readonly stderr: string[] = []
  readonly ready: Promise<void>

  constructor(python: string) {
    this.proc = spawn(python, [FIXTURE], { stdio: ['pipe', 'pipe', 'pipe'] })
    createInterface({ input: this.proc.stderr }).on('line', (line) => this.stderr.push(line))
    let markReady: () => void = () => {}
    this.ready = new Promise((res) => (markReady = res))
    createInterface({ input: this.proc.stdout }).on('line', (line) => {
      const frame = JSON.parse(line) as Frame
      if (typeof frame.id === 'number') {
        this.pending.get(frame.id)?.(frame)
        this.pending.delete(frame.id)
      } else {
        this.notifications.push(frame)
        if (frame.type === 'ready') markReady()
      }
    })
  }

  /** Resolve with the value, or reject with the bridge's error message. */
  call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++
    return new Promise<T>((res, rej) => {
      this.pending.set(id, (frame) => {
        if (frame.ok) res(frame.value as T)
        else rej(new Error(String(frame.error)))
      })
      this.proc.stdin.write(`${JSON.stringify({ id, method, params })}\n`)
    })
  }

  /** Notifications of one kind, from where the last call to this left off. */
  private seen = 0
  takeNotifications(type: string): Frame[] {
    const fresh = this.notifications.slice(this.seen)
    this.seen = this.notifications.length
    return fresh.filter((n) => n.type === type)
  }

  /** Wait until a notification of `type` reports one of `phases`. */
  async untilPhase(type: string, phases: string[], timeoutMs: number): Promise<Frame[]> {
    const deadline = Date.now() + timeoutMs
    const collected: Frame[] = []
    while (Date.now() < deadline) {
      for (const n of this.takeNotifications(type)) {
        collected.push(n)
        if (phases.includes(String(n.phase))) return collected
      }
      await new Promise((r) => setTimeout(r, 25))
    }
    throw new Error(`no ${type} ${phases.join('/')} within ${timeoutMs} ms: ${JSON.stringify(collected)}`)
  }

  close(): void {
    this.proc.stdin.end()
    this.proc.kill()
  }
}

describe.skipIf(!PYTHON)('the bridge on a simulated arm (BRIDGE_PYTHON)', () => {
  let bridge: Bridge

  beforeAll(async () => {
    bridge = new Bridge(PYTHON!)
    await bridge.ready
  }, 30_000)

  afterAll(() => bridge?.close())

  it('reports the rustypot-backed release it is running on', async () => {
    const info = await bridge.call<{ lerobotVersion: string; modules: Record<string, boolean> }>('env.info')
    expect(info.lerobotVersion).toMatch(/^0\.(7|[89]|\d{2,})\./)
    expect(info.modules.rustypot).toBe(true)
  })

  it('finds the IDs answering on a port without opening a session', async () => {
    const presence = await bridge.call<{ ids: number[]; models: Record<string, number>; baudrate: number }>(
      'bus.presentIds',
      { port: PORT }
    )
    expect(presence.ids).toEqual([1, 2, 3, 4, 5, 6])
    expect(presence.models['1']).toBe(777)
    expect(presence.baudrate).toBe(1_000_000)
  })

  it('scans every baud rate and finds the stray motor on a slow one', async () => {
    const scan = await bridge.call<{ found: Record<string, number[]> }>('bus.scan', { port: PORT })
    expect(scan.found).toEqual({ '1000000': [1, 2, 3, 4, 5, 6], '115200': [7] })
  })

  it('opens the bus and reads the full table, signed telemetry included', async () => {
    const opened = await bridge.call<{ motorIds: Record<string, number> }>('bus.open', { port: PORT })
    expect(Object.keys(opened.motorIds)).toEqual([...MOTOR_NAMES])

    const state = await bridge.call<{
      motors: {
        name: string
        online: boolean
        position: number
        rangeMin: number
        rangeMax: number
        telemetry: { load: number; voltage: number }
        identity: { modelNumber: number }
      }[]
    }>('bus.state')
    expect(state.motors.map((m) => m.name)).toEqual([...MOTOR_NAMES])
    for (const m of state.motors) {
      expect(m.online).toBe(true)
      expect(m.position).toBeGreaterThanOrEqual(m.rangeMin)
      expect(m.position).toBeLessThanOrEqual(m.rangeMax)
      expect(m.identity.modelNumber).toBe(777)
      expect(m.telemetry.voltage).toBe(121)
      // Present_Load is sign-magnitude; it must arrive decoded, not as 0x8078.
      expect(m.telemetry.load).toBe(-120)
    }
  })

  it('refuses the ID writes that cannot or should not happen', async () => {
    await expect(bridge.call('motor.writeId', { toId: 2, fromId: 2 })).rejects.toThrow(/already has ID 2/)
    await expect(bridge.call('motor.writeId', { toId: 9, fromId: 99 })).rejects.toThrow(/No motor answered at ID 99/)
    await expect(bridge.call('motor.writeId', { toId: 3, fromId: 2 })).rejects.toThrow(/already answered.*elbow_flex/)
  })

  it('re-IDs one motor on the populated bus and keeps the session usable', async () => {
    const moved = await bridge.call<{ verified: boolean; motorIds: Record<string, number>; presentAfter: number[] }>(
      'motor.writeId',
      { toId: 9, fromId: 2 }
    )
    expect(moved.verified).toBe(true)
    expect(moved.motorIds.shoulder_lift).toBe(9)
    expect(moved.presentAfter).toEqual([1, 3, 4, 5, 6, 9])

    // The bus was rebuilt around the new ID: the table still reads, by name.
    const state = await bridge.call<{ motors: { name: string; id: number; online: boolean }[] }>('bus.state')
    const lift = state.motors.find((m) => m.name === 'shoulder_lift')!
    expect(lift.id).toBe(9)
    expect(lift.online).toBe(true)

    const back = await bridge.call<{ verified: boolean }>('motor.writeId', { toId: 2, fromId: 9 })
    expect(back.verified).toBe(true)
  })

  it('writes limits through the EEPROM lock and reads them back as calibration', async () => {
    await bridge.call('motor.setLimits', { motor: 'shoulder_pan', rangeMin: 1000, rangeMax: 3000 })
    const cal = await bridge.call<Record<string, { range_min: number; range_max: number; id: number }>>(
      'calibration.read'
    )
    expect(cal.shoulder_pan).toMatchObject({ id: 1, range_min: 1000, range_max: 3000 })
  })

  it('applies LeRobot\u2019s recommended motor settings', async () => {
    await expect(bridge.call('bus.configure')).resolves.toEqual({ configured: true })
  })

  it('drives a whole pose with one sync write', async () => {
    await bridge.call('motor.torque', { enabled: true })
    const start = await bridge.call<{ positions: Record<string, number> }>('bus.positions')
    const goal = start.positions.wrist_flex + 300
    const written = await bridge.call<{ written: string[] }>('motor.moveMany', { positions: { wrist_flex: goal } })
    expect(written.written).toEqual(['wrist_flex'])
    await new Promise((r) => setTimeout(r, 200))
    const after = await bridge.call<{ positions: Record<string, number> }>('bus.positions')
    expect(after.positions.wrist_flex).toBe(goal)
  })

  it('runs the motion test through every joint and back home', async () => {
    const start = await bridge.call<{ home: Record<string, number>; limits: Record<string, { min: number; max: number }> }>(
      'motion.start',
      { countdownS: 0, settleS: 0, speed: 1_000_000 }
    )
    expect(Object.keys(start.home)).toEqual([...MOTOR_NAMES])
    const frames = await bridge.untilPhase('motionTest', ['done', 'error', 'cancelled'], 20_000)
    const last = frames.at(-1)!
    expect(last.phase, JSON.stringify(last)).toBe('done')
    expect(last.home).toEqual(start.home)
    // Every joint with a turn of its own was swept; elbow_flex rides along with shoulder_lift.
    const groups = new Set(frames.filter((f) => f.phase === 'joint').map((f) => f.group))
    expect([...groups]).toEqual(['shoulder_pan', 'shoulder_lift', 'wrist_flex', 'wrist_roll', 'gripper'])
    expect(frames.some((f) => f.phase === 'joint' && f.motor === 'elbow_flex')).toBe(true)
    const positions = await bridge.call<{ positions: Record<string, number> }>('bus.positions')
    expect(positions.positions).toEqual(start.home)
  }, 30_000)

  it('auto-calibrates by finding the hard stops and writes them to EEPROM', async () => {
    const start = await bridge.call<{ measures: string[]; previous: Record<string, { min: number; max: number }> }>(
      'autocal.start',
      { settleS: 0, speed: 4000 }
    )
    expect(start.measures).toEqual(['elbow_flex', 'gripper', 'shoulder_lift', 'shoulder_pan', 'wrist_flex'])
    const frames = await bridge.untilPhase('autoCalibration', ['done', 'error', 'cancelled'], 60_000)
    const last = frames.at(-1)!
    expect(last.phase, JSON.stringify(last)).toBe('done')

    // The hard stops the fixture builds the arm with, within the stall tolerance.
    const stops: Record<string, [number, number]> = {
      shoulder_pan: [700, 3400],
      shoulder_lift: [800, 3300],
      elbow_flex: [900, 3200],
      wrist_flex: [600, 3500],
      gripper: [1900, 3300]
    }
    const ranges = last.ranges as Record<string, { min: number; max: number }>
    for (const [motor, [lo, hi]] of Object.entries(stops)) {
      expect(Math.abs(ranges[motor].min - lo), `${motor} min`).toBeLessThanOrEqual(3)
      expect(Math.abs(ranges[motor].max - hi), `${motor} max`).toBeLessThanOrEqual(3)
    }
    // wrist_roll was left alone, and the result landed in the motors.
    expect(ranges.wrist_roll).toBeUndefined()
    const cal = await bridge.call<Record<string, { range_min: number; range_max: number }>>('calibration.read')
    expect(cal.gripper.range_min).toBe(ranges.gripper.min)
    expect(cal.gripper.range_max).toBe(ranges.gripper.max)
    expect(cal.wrist_roll).toMatchObject({ range_min: 0, range_max: 4095 })
  }, 90_000)

  it('closes cleanly', async () => {
    await expect(bridge.call('bus.close')).resolves.toEqual({ closed: true })
    await expect(bridge.call('bus.state')).rejects.toThrow(/No motor bus is open/)
  })
})
