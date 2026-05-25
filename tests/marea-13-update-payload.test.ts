/**
 * Tests for start_date / end_date handling in the single-task update and
 * create paths, plus the fail-loud guards against `field=<x> value=<y>`
 * misuse and unknown bulk-update field names.
 *
 * Background: Vikunja #357 was first closed with the filter language plus
 * saved-filter persistence in deploy/marea.12, but the schema bump for
 * `startDate` / `endDate` on the update path never actually shipped, so
 * 19 audited start dates had to be applied via direct REST. This file pins
 * the regression so the next dist regen does not silently lose them again.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { updateTask } from '../src/tools/tasks/crud/TaskUpdateService';
import { createTask } from '../src/tools/tasks/crud/TaskCreationService';
import { getClientFromContext } from '../src/client';
import { isAuthenticationError } from '../src/utils/auth-error-handler';
import { withRetry } from '../src/utils/retry';
import { applyFieldUpdate } from '../src/tools/tasks/validation';
import { MCPError } from '../src/types';

jest.mock('../src/client');
jest.mock('../src/utils/auth-error-handler');
jest.mock('../src/utils/retry');
jest.mock('../src/utils/logger');

describe('marea.13: startDate / endDate update payload + fail-loud guards', () => {
  const TASK_ID = 4242;
  const baseTask = {
    id: TASK_ID,
    title: 'pinned task',
    description: 'existing description',
    project_id: 7,
    priority: 2,
    done: false,
    due_date: '0001-01-01T00:00:00Z',
    start_date: '0001-01-01T00:00:00Z',
    end_date: '0001-01-01T00:00:00Z',
    labels: [],
    assignees: [],
  } as Record<string, unknown>;

  const mockClient = {
    tasks: {
      getTask: jest.fn(),
      updateTask: jest.fn(),
      createTask: jest.fn(),
      deleteTask: jest.fn(),
      bulkAssignUsersToTask: jest.fn(),
      removeUserFromTask: jest.fn(),
      updateTaskLabels: jest.fn(),
    },
  } as Record<string, Record<string, jest.Mock>>;

  beforeEach(() => {
    jest.clearAllMocks();
    (getClientFromContext as jest.Mock).mockResolvedValue(mockClient);
    (isAuthenticationError as jest.Mock).mockReturnValue(false);
    (withRetry as jest.Mock).mockImplementation((fn: unknown) => (fn as () => unknown)());
  });

  describe('updateTask sends start_date / end_date in the REST body', () => {
    it('forwards startDate as start_date in the PATCH body and the post-update fetch reflects it', async () => {
      const newStart = '2026-06-15T00:00:00Z';
      // 1st get: read existing state for diffing. Every subsequent get
      // returns the post-update state (the wrapper does one final fetch
      // before returning, which is what the caller observes).
      mockClient.tasks.getTask
        .mockResolvedValueOnce({ ...baseTask })
        .mockResolvedValue({ ...baseTask, start_date: newStart });
      mockClient.tasks.updateTask.mockResolvedValue({ ...baseTask, start_date: newStart });

      await updateTask({ id: TASK_ID, startDate: newStart });

      // Body actually sent to Vikunja must contain start_date in snake_case.
      expect(mockClient.tasks.updateTask).toHaveBeenCalledTimes(1);
      const [calledId, body] = mockClient.tasks.updateTask.mock.calls[0] as [number, Record<string, unknown>];
      expect(calledId).toBe(TASK_ID);
      expect(body.start_date).toBe(newStart);
      expect(body.start_date).not.toMatch(/^0001-/);

      // The final getTask the wrapper issues (acceptance test #2 in #357)
      // must observe the new start_date, not Vikunja's "unset" sentinel.
      const finalFetchCall = mockClient.tasks.getTask.mock.results[mockClient.tasks.getTask.mock.results.length - 1];
      const finalTask = await finalFetchCall.value;
      expect(finalTask.start_date).toBe(newStart);
    });

    it('forwards endDate as end_date in the PATCH body', async () => {
      const newEnd = '2026-07-01T12:00:00Z';
      mockClient.tasks.getTask
        .mockResolvedValueOnce({ ...baseTask })
        .mockResolvedValueOnce({ ...baseTask, end_date: newEnd });
      mockClient.tasks.updateTask.mockResolvedValue({ ...baseTask, end_date: newEnd });

      await updateTask({ id: TASK_ID, endDate: newEnd });

      const [, body] = mockClient.tasks.updateTask.mock.calls[0] as [number, Record<string, unknown>];
      expect(body.end_date).toBe(newEnd);
    });

    it('rejects malformed startDate before issuing any HTTP call', async () => {
      await expect(updateTask({ id: TASK_ID, startDate: 'tomorrow-ish' })).rejects.toThrow(
        /valid ISO 8601/,
      );
      expect(mockClient.tasks.updateTask).not.toHaveBeenCalled();
    });
  });

  describe('createTask sends start_date / end_date in the POST body', () => {
    it('forwards startDate and endDate as start_date / end_date on creation', async () => {
      const start = '2026-06-15T00:00:00Z';
      const end = '2026-06-30T00:00:00Z';
      const created = { ...baseTask, id: 9001, start_date: start, end_date: end };
      mockClient.tasks.createTask.mockResolvedValue(created);
      mockClient.tasks.getTask.mockResolvedValue(created);

      await createTask({
        projectId: 7,
        title: 'with dates',
        startDate: start,
        endDate: end,
      });

      expect(mockClient.tasks.createTask).toHaveBeenCalledTimes(1);
      const [projectIdArg, body] = mockClient.tasks.createTask.mock.calls[0] as [number, Record<string, unknown>];
      expect(projectIdArg).toBe(7);
      expect(body.start_date).toBe(start);
      expect(body.end_date).toBe(end);
    });
  });

  describe("fail-loud on field=<x> value=<y> misuse (subcommand=update / create)", () => {
    it('updateTask throws if field is passed (bulk-update misuse)', async () => {
      await expect(
        updateTask({ id: TASK_ID, field: 'start_date', value: '2026-06-15T00:00:00Z' } as Record<string, unknown>),
      ).rejects.toThrow(/bulk-update/);
      expect(mockClient.tasks.updateTask).not.toHaveBeenCalled();
    });

    it('updateTask throws even if only field is set (no value)', async () => {
      await expect(
        updateTask({ id: TASK_ID, field: 'foo' } as Record<string, unknown>),
      ).rejects.toThrow(/bulk-update/);
    });

    it('createTask throws if field/value are passed', async () => {
      await expect(
        createTask({
          projectId: 7,
          title: 'bad call',
          field: 'start_date',
          value: '2026-06-15T00:00:00Z',
        } as Record<string, unknown>),
      ).rejects.toThrow(/bulk-update/);
      expect(mockClient.tasks.createTask).not.toHaveBeenCalled();
    });
  });

  describe('applyFieldUpdate fails loud on unsupported field names', () => {
    it('throws an MCPError on an unknown field (no more silent skip)', () => {
      expect(() =>
        applyFieldUpdate({} as never, 'foo', 'bar'),
      ).toThrow(MCPError);
      expect(() =>
        applyFieldUpdate({} as never, 'foo', 'bar'),
      ).toThrow(/Unsupported field/);
    });

    it('still returns the task untouched when field is undefined (the explicit no-op gate)', () => {
      const task = { title: 't' } as Record<string, unknown>;
      const result = applyFieldUpdate(task as never, undefined, 'whatever');
      expect(result).toBe(task);
      expect(task.title).toBe('t');
    });

    it('writes start_date / end_date for both snake_case and camelCase aliases', () => {
      const a = {} as Record<string, unknown>;
      const b = {} as Record<string, unknown>;
      const c = {} as Record<string, unknown>;
      const d = {} as Record<string, unknown>;
      applyFieldUpdate(a as never, 'start_date', '2026-06-01T00:00:00Z');
      applyFieldUpdate(b as never, 'startDate', '2026-06-02T00:00:00Z');
      applyFieldUpdate(c as never, 'end_date', '2026-06-30T00:00:00Z');
      applyFieldUpdate(d as never, 'endDate', '2026-07-01T00:00:00Z');
      expect(a.start_date).toBe('2026-06-01T00:00:00Z');
      expect(b.start_date).toBe('2026-06-02T00:00:00Z');
      expect(c.end_date).toBe('2026-06-30T00:00:00Z');
      expect(d.end_date).toBe('2026-07-01T00:00:00Z');
    });
  });
});
