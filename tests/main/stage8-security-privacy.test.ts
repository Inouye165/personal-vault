import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DocumentSearchExceptionsRequestSchema } from '../../src/shared/validation/document-schemas'
import {
  PeopleGetLifeStoryRequestSchema,
  PeopleSetMilestoneOverrideRequestSchema,
  PeopleUpdateLifeStoryPrefsRequestSchema
} from '../../src/shared/validation/people-ipc-schemas'

describe('Stage 8 C5: Security, Privacy & Isolation Regression Checks', () => {
  it('validates and rejects malformed Stage 7 Life Story & milestone IPC payloads via Zod', () => {
    expect(PeopleGetLifeStoryRequestSchema.safeParse({ identityId: '' }).success).toBe(false)
    expect(
      PeopleUpdateLifeStoryPrefsRequestSchema.safeParse({
        identityId: 'id-1',
        viewMode: 'invalid_mode'
      }).success
    ).toBe(false)
    expect(
      PeopleUpdateLifeStoryPrefsRequestSchema.safeParse({
        identityId: 'id-1',
        slideshowIntervalMs: 100
      }).success
    ).toBe(false)
    expect(
      PeopleSetMilestoneOverrideRequestSchema.safeParse({
        identityId: 'id-1',
        slotKey: 'year:2024',
        fileLocationId: -5,
        overrideKind: 'selected'
      }).success
    ).toBe(false)
  })

  it('bounds DocumentSearchExceptionsRequestSchema limit and offset against abuse', () => {
    expect(DocumentSearchExceptionsRequestSchema.safeParse({ limit: 500 }).success).toBe(false)
    expect(DocumentSearchExceptionsRequestSchema.safeParse({ limit: 10, offset: -1 }).success).toBe(
      false
    )
    expect(
      DocumentSearchExceptionsRequestSchema.safeParse({ limit: 50, offset: 100 }).success
    ).toBe(true)
  })

  it('zeros temporary secret buffers in deriveKek and clears secretCache on terminal jobs (AUD-08)', () => {
    const codecSrc = readFileSync(resolve('src/main/services/backup/codec.ts'), 'utf8')
    expect(codecSrc).toContain('secretBuf.fill(0)')
    const coordSrc = readFileSync(resolve('src/main/services/backup/coordinator.ts'), 'utf8')
    expect(coordSrc).toContain('this.secretCache.delete(dest.id)')
    expect(coordSrc).toContain('this.secretCache.delete(job.destinationId)')
  })

  it('keeps Stage 6 & 7 IPC handlers registered through the validated handle wrapper', () => {
    const peopleHandlers = readFileSync(resolve('src/main/ipc/people-handlers.ts'), 'utf8')
    expect(peopleHandlers).toContain('PEOPLE_GET_LIFE_STORY')
    expect(peopleHandlers).toContain('PEOPLE_UPDATE_LIFE_STORY_PREFS')
    expect(peopleHandlers).toContain('PEOPLE_SET_MILESTONE_OVERRIDE')
    expect(peopleHandlers).not.toContain('ipcMain.handle(')
  })
})
