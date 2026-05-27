/**
 * Tests for Vikunja #401 (marea-15):
 *
 * `create projectId=N title=... labels=[BAD_ID]` propagates the real HTTP
 * status + body of the failing Vikunja request (POST /tasks/{id}/labels/bulk)
 * instead of replacing it with the generic LABEL_CREATE "known limitation"
 * message. Mirrors the marea-14 fix applied to `updateTaskLabels`.
 *
 * Note: a label failure during create triggers `rollbackTaskCreation`, which
 * wraps the inner error in "Failed to complete task creation: <inner>...".
 * The HTTP detail therefore appears inside the wrapped message, not at the
 * top level. The tests assert on substring presence accordingly.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { createTask } from '../src/tools/tasks/crud/TaskCreationService';
import { getClientFromContext } from '../src/client';
import { isAuthenticationError } from '../src/utils/auth-error-handler';
import { withRetry } from '../src/utils/retry';
import { MCPError } from '../src/types';

jest.mock('../src/client');
jest.mock('../src/utils/auth-error-handler');
jest.mock('../src/utils/retry');
jest.mock('../src/utils/logger');

describe('marea-15: addLabelsToTask surfaces real HTTP status on create', () => {
  const PROJECT_ID = 7;
  const TASK_ID = 4242;
  const baseTask = {
    id: TASK_ID,
    title: 'created task',
    description: '',
    project_id: PROJECT_ID,
    priority: 0,
    done: false,
    due_date: '0001-01-01T00:00:00Z',
    start_date: '0001-01-01T00:00:00Z',
    end_date: '0001-01-01T00:00:00Z',
    labels: [],
    assignees: [],
  } as Record<string, unknown>;

  const mockClient = {
    tasks: {
      createTask: jest.fn(),
      getTask: jest.fn(),
      updateTaskLabels: jest.fn(),
      deleteTask: jest.fn(),
      bulkAssignUsersToTask: jest.fn(),
    },
  } as Record<string, Record<string, jest.Mock>>;

  beforeEach(() => {
    jest.clearAllMocks();
    (getClientFromContext as jest.Mock).mockResolvedValue(mockClient);
    (withRetry as jest.Mock).mockImplementation((fn: unknown) => (fn as () => unknown)());
    mockClient.tasks.createTask.mockResolvedValue({ ...baseTask });
    mockClient.tasks.getTask.mockResolvedValue({ ...baseTask });
    mockClient.tasks.deleteTask.mockResolvedValue({});
  });

  it('propagates HTTP 403 status + body for an auth-classified label failure', async () => {
    (isAuthenticationError as jest.Mock).mockReturnValue(true);
    const vikunjaError = Object.assign(new Error('Forbidden'), {
      status: 403,
      response: { status: 403, data: { code: 7003, message: 'You do not have access' } },
    });
    mockClient.tasks.updateTaskLabels.mockRejectedValueOnce(vikunjaError);

    let captured: MCPError | null = null;
    try {
      await createTask({ projectId: PROJECT_ID, title: 'task with bad label', labels: [5] });
    } catch (err) {
      captured = err instanceof MCPError ? err : null;
    }
    expect(captured).not.toBeNull();
    expect(captured!.message).toContain('HTTP 403');
    expect(captured!.message).toContain('You do not have access');
    // Rollback wrapper is preserved.
    expect(captured!.message).toContain('Failed to complete task creation');
  });

  it('propagates HTTP 404 status + body for a non-existent label id', async () => {
    (isAuthenticationError as jest.Mock).mockReturnValue(false);
    const vikunjaError = Object.assign(new Error('Not Found'), {
      status: 404,
      response: { status: 404, data: { code: 1004, message: 'This label does not exist.' } },
    });
    mockClient.tasks.updateTaskLabels.mockRejectedValueOnce(vikunjaError);

    let capturedMessage = '';
    try {
      await createTask({ projectId: PROJECT_ID, title: 'task with missing label', labels: [999999] });
    } catch (err) {
      capturedMessage = err instanceof Error ? err.message : String(err);
    }
    expect(capturedMessage).toContain('Failed to add labels to task');
    expect(capturedMessage).toContain('HTTP 404');
    expect(capturedMessage).toContain('This label does not exist.');
    // The DoD example from #401.
    expect(capturedMessage).toMatch(/HTTP 404/);
  });

  it('propagates HTTP 422 status + body for a non-auth label validation failure', async () => {
    (isAuthenticationError as jest.Mock).mockReturnValue(false);
    const vikunjaError = Object.assign(new Error('Unprocessable Entity'), {
      status: 422,
      response: { status: 422, data: { code: 4001, message: 'Invalid label id' } },
    });
    mockClient.tasks.updateTaskLabels.mockRejectedValueOnce(vikunjaError);

    let capturedMessage = '';
    try {
      await createTask({ projectId: PROJECT_ID, title: 'task with bad label', labels: [0] });
    } catch (err) {
      capturedMessage = err instanceof Error ? err.message : String(err);
    }
    expect(capturedMessage).toContain('Failed to add labels to task');
    expect(capturedMessage).toContain('HTTP 422');
    expect(capturedMessage).toContain('Invalid label id');
    // The generic "known limitation" line must NOT be the entire user-facing message.
    expect(capturedMessage).not.toMatch(/^Label operations may have authentication issues/);
  });

  it('preserves the original error when no HTTP status can be inferred', async () => {
    (isAuthenticationError as jest.Mock).mockReturnValue(false);
    const opaqueError = new Error('network blip');
    mockClient.tasks.updateTaskLabels.mockRejectedValueOnce(opaqueError);

    let capturedMessage = '';
    try {
      await createTask({ projectId: PROJECT_ID, title: 'task with bad label', labels: [5] });
    } catch (err) {
      capturedMessage = err instanceof Error ? err.message : String(err);
    }
    // No HTTP signal, so the original message bubbles up through rollback.
    expect(capturedMessage).toContain('network blip');
  });

  it('triggers rollback (deleteTask) when the label step fails', async () => {
    (isAuthenticationError as jest.Mock).mockReturnValue(false);
    mockClient.tasks.updateTaskLabels.mockRejectedValueOnce(
      Object.assign(new Error('boom'), {
        status: 500,
        response: { status: 500, data: 'server explosion' },
      }),
    );

    try {
      await createTask({ projectId: PROJECT_ID, title: 'will rollback', labels: [5] });
    } catch {
      // Swallowed; we only care about the rollback side-effect here.
    }
    expect(mockClient.tasks.deleteTask).toHaveBeenCalledWith(TASK_ID);
  });
});
