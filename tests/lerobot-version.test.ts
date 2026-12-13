import { describe, expect, it } from 'vitest'
import { LEROBOT_REQUIREMENT, MAX_LEROBOT, MIN_LEROBOT, lerobotSupport } from '../src/shared/devices'
import { buildInstallLerobotCommand } from '../src/main/python/installer'

/**
 * LeRobot 0.7.0 replaced the Feetech motor bus with the rustypot-backed
 * SerialMotorsBus, and the bridge drives that one: an older release has none of
 * it, and a newer one may move the private pieces the bridge reaches for. An
 * unpinned install picks up whatever is newest on PyPI, so the pin and the
 * Settings warning both hang off the MIN_LEROBOT..MAX_LEROBOT window.
 */
describe('lerobotSupport', () => {
  it('accepts the releases the bridge was written against', () => {
    for (const v of ['0.7.0', '0.7.1']) expect(lerobotSupport(v).supported).toBe(true)
  })

  it('rejects the releases before the rustypot bus, and says what to install', () => {
    for (const v of ['0.5.1', '0.6.0', '0.6.1']) {
      const res = lerobotSupport(v)
      expect(res.supported).toBe(false)
      expect(res.reason).toContain(`lerobot${LEROBOT_REQUIREMENT}`)
      expect(res.reason).toMatch(/predates/)
    }
  })

  it('warns about a release newer than the window without claiming it is broken', () => {
    for (const v of ['0.8.0', '1.0.0']) {
      const res = lerobotSupport(v)
      expect(res.supported).toBe(false)
      expect(res.reason).toMatch(/newer/)
      expect(res.reason).toMatch(/may still work/)
      expect(res.reason).toContain(`lerobot${LEROBOT_REQUIREMENT}`)
    }
  })

  it('does not guess about builds it cannot parse', () => {
    for (const v of [null, undefined, 'unknown', '']) expect(lerobotSupport(v).supported).toBe(true)
  })
})

describe('installing LeRobot', () => {
  it('pins a PyPI install to the supported window', () => {
    const cmd = buildInstallLerobotCommand({ venvPath: '/venv' })
    expect(LEROBOT_REQUIREMENT).toBe(
      `>=${MIN_LEROBOT[0]}.${MIN_LEROBOT[1]},<${MAX_LEROBOT[0]}.${MAX_LEROBOT[1] + 1}`
    )
    expect(cmd.args.at(-1)).toBe(`lerobot[core_scripts,feetech]${LEROBOT_REQUIREMENT}`)
  })

  it('leaves an editable install from a checkout alone', () => {
    const cmd = buildInstallLerobotCommand({ venvPath: '/venv', sourcePath: '/src/lerobot' })
    expect(cmd.args).toContain('.[core_scripts,feetech]')
    expect(cmd.args.join(' ')).not.toContain('<')
  })
})
