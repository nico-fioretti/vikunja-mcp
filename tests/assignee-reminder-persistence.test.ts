/**
 * Regression tests for two persistence bugs against current Vikunja servers:
 *
 * 1. add-reminder: an absolute reminder must be sent under the `reminder` key.
 *    The TaskReminder type calls it `reminder_date`, but the server expects
 *    `reminder` and silently stores a zero (0001-01-01) reminder otherwise.
 *
 * 2. assign: the bulk assignee endpoint (bulkAssignUsersToTask) responds 2xx
 *    but does not persist, so assignment silently no-ops. Assigning each user
 *    via the single-assignee endpoint (assignUserToTask) persists correctly.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { addReminder } from '../src/tools/tasks/reminders';
import { AssigneeOperationsService } from '../src/tools/tasks/assignees/AssigneeOperationsService';
import { getClientFromContext } from '../src/client';
import { withRetry } from '../src/utils/retry';

jest.mock('../src/client');
jest.mock('../src/utils/retry');
jest.mock('../src/utils/auth-error-handler');
jest.mock('../src/utils/logger');

describe('add-reminder persists the `reminder` API field', () => {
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

describe('assign uses the single-assignee endpoint per user', () => {
  const TASK_ID = 4242;
  const mockClient = {
    tasks: {
      assignUserToTask: jest.fn(),
      bulkAssignUsersToTask: jest.fn(),
    },
  } as Record<string, Record<string, jest.Mock>>;

  beforeEach(() => {
    jest.clearAllMocks();
    (getClientFromContext as jest.Mock).mockResolvedValue(mockClient);
    (withRetry as jest.Mock).mockImplementation((fn: unknown) => (fn as () => unknown)());
    mockClient.tasks.assignUserToTask.mockResolvedValue({});
  });

  it('calls assignUserToTask once per assignee with (taskId, userId)', async () => {
    await AssigneeOperationsService.assignUsersToTask(TASK_ID, [1, 7]);

    expect(mockClient.tasks.assignUserToTask).toHaveBeenCalledTimes(2);
    expect(mockClient.tasks.assignUserToTask).toHaveBeenNthCalledWith(1, TASK_ID, 1);
    expect(mockClient.tasks.assignUserToTask).toHaveBeenNthCalledWith(2, TASK_ID, 7);
  });

  it('does not use the broken bulk endpoint', async () => {
    await AssigneeOperationsService.assignUsersToTask(TASK_ID, [1]);

    expect(mockClient.tasks.bulkAssignUsersToTask).not.toHaveBeenCalled();
    expect(mockClient.tasks.assignUserToTask).toHaveBeenCalledTimes(1);
  });
});
