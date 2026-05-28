/**
 * Tests for the marea-16 fixes (wrapper Bug 8/9):
 *
 * Bug 8 — add-reminder: Vikunja v2.3.0 stores an absolute reminder under the
 * `reminder` key. node-vikunja's TaskReminder type still calls it
 * `reminder_date`, so the old code sent that key and Vikunja stored a zero
 * (0001-01-01) reminder. The fix reads/writes the `reminder` field.
 *
 * Bug 9 — assign: the bulk assignee endpoint (bulkAssignUsersToTask) responds
 * 2xx but persists nothing on v2.3.0, so assignment silently no-ops. The fix
 * assigns each user via the single REST endpoint PUT /tasks/{id}/assignees
 * with { user_id }.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { addReminder } from '../src/tools/tasks/reminders';
import { AssigneeOperationsService } from '../src/tools/tasks/assignees/AssigneeOperationsService';
import { getClientFromContext } from '../src/client';
import { vikunjaRestRequest } from '../src/utils/vikunja-rest';
import { withRetry } from '../src/utils/retry';
import type { AuthManager } from '../src/auth/AuthManager';

jest.mock('../src/client');
jest.mock('../src/utils/vikunja-rest');
jest.mock('../src/utils/retry');
jest.mock('../src/utils/auth-error-handler');
jest.mock('../src/utils/logger');

describe('marea-16 Bug 8: add-reminder persists the `reminder` API field', () => {
  const TASK_ID = 4242;
  const NEW_DATE = '2028-02-28T08:00:00Z';
  const mockClient = {
    tasks: {
      getTask: jest.fn(),
      updateTask: jest.fn(),
    },
  } as Record<string, Record<string, jest.Mock>>;

  beforeEach(() => {
    jest.clearAllMocks();
    (getClientFromContext as jest.Mock).mockResolvedValue(mockClient);
    mockClient.tasks.getTask.mockResolvedValue({ id: TASK_ID, title: 't', reminders: [] });
    mockClient.tasks.updateTask.mockResolvedValue({ id: TASK_ID });
  });

  it('sends the new reminder under `reminder`, never `reminder_date`', async () => {
    await addReminder({ id: TASK_ID, reminderDate: NEW_DATE });

    expect(mockClient.tasks.updateTask).toHaveBeenCalledTimes(1);
    const body = mockClient.tasks.updateTask.mock.calls[0][1] as {
      reminders: Array<Record<string, unknown>>;
    };
    expect(body.reminders).toEqual([{ reminder: NEW_DATE }]);
    // Regression guard: the old buggy key must not reappear.
    expect(JSON.stringify(body.reminders)).not.toContain('reminder_date');
  });

  it('preserves existing reminders read from the `reminder` field', async () => {
    mockClient.tasks.getTask.mockResolvedValue({
      id: TASK_ID,
      title: 't',
      reminders: [{ reminder: '2027-01-01T00:00:00Z' }],
    });

    await addReminder({ id: TASK_ID, reminderDate: NEW_DATE });

    const body = mockClient.tasks.updateTask.mock.calls[0][1] as {
      reminders: Array<Record<string, unknown>>;
    };
    expect(body.reminders).toEqual([
      { reminder: '2027-01-01T00:00:00Z' },
      { reminder: NEW_DATE },
    ]);
  });
});

describe('marea-16 Bug 9: assign uses the single REST endpoint per user', () => {
  const TASK_ID = 4242;
  const authManager = {} as unknown as AuthManager;

  beforeEach(() => {
    jest.clearAllMocks();
    // withRetry just runs the operation in tests.
    (withRetry as jest.Mock).mockImplementation((fn: unknown) => (fn as () => unknown)());
    (vikunjaRestRequest as jest.Mock).mockResolvedValue(null);
  });

  it('calls PUT /tasks/{id}/assignees with { user_id } for each assignee', async () => {
    await AssigneeOperationsService.assignUsersToTask(TASK_ID, [1, 7], authManager);

    expect(vikunjaRestRequest).toHaveBeenCalledTimes(2);
    expect(vikunjaRestRequest).toHaveBeenNthCalledWith(
      1,
      authManager,
      'PUT',
      `/tasks/${TASK_ID}/assignees`,
      { user_id: 1 },
    );
    expect(vikunjaRestRequest).toHaveBeenNthCalledWith(
      2,
      authManager,
      'PUT',
      `/tasks/${TASK_ID}/assignees`,
      { user_id: 7 },
    );
  });

  it('does not use the broken bulk assignee path', async () => {
    await AssigneeOperationsService.assignUsersToTask(TASK_ID, [1], authManager);

    const paths = (vikunjaRestRequest as jest.Mock).mock.calls.map((c) => c[2]);
    expect(paths.every((p) => p === `/tasks/${TASK_ID}/assignees`)).toBe(true);
    expect(JSON.stringify(paths)).not.toContain('bulk');
  });
});
