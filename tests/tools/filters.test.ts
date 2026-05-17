/**
 * Tests for filters tool
 *
 * The filters tool persists saved filters in Vikunja itself via the
 * `saved-filters` REST helper. These tests mock that helper so the tool's
 * argument handling, filter-string building and response shaping can be
 * exercised without a live Vikunja server.
 */

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { registerFiltersTool } from '../../src/tools/filters';
import * as savedFilters from '../../src/utils/saved-filters';
import type { VikunjaSavedFilter } from '../../src/utils/saved-filters';
import type { MockServer } from '../types/mocks';
import { MCPError, ErrorCode } from '../../src/types';
import { AuthManager } from '../../src/auth/AuthManager';
import { parseMarkdown } from '../utils/markdown';

// Mock the logger
jest.mock('../../src/utils/logger');

// Mock the network-facing saved-filter functions; keep the pure helpers
// (id parsing/conversion) real.
jest.mock('../../src/utils/saved-filters', () => {
  const actual = jest.requireActual('../../src/utils/saved-filters') as typeof savedFilters;
  return {
    ...actual,
    createSavedFilter: jest.fn(),
    getSavedFilter: jest.fn(),
    listSavedFilters: jest.fn(),
    updateSavedFilter: jest.fn(),
    deleteSavedFilter: jest.fn(),
  };
});

const mockCreate = savedFilters.createSavedFilter as jest.MockedFunction<
  typeof savedFilters.createSavedFilter
>;
const mockGet = savedFilters.getSavedFilter as jest.MockedFunction<typeof savedFilters.getSavedFilter>;
const mockList = savedFilters.listSavedFilters as jest.MockedFunction<
  typeof savedFilters.listSavedFilters
>;
const mockUpdate = savedFilters.updateSavedFilter as jest.MockedFunction<
  typeof savedFilters.updateSavedFilter
>;
const mockDelete = savedFilters.deleteSavedFilter as jest.MockedFunction<
  typeof savedFilters.deleteSavedFilter
>;

/** Builds a VikunjaSavedFilter fixture. */
function fakeFilter(overrides: Partial<VikunjaSavedFilter> = {}): VikunjaSavedFilter {
  return {
    id: 6,
    title: 'Test Filter',
    description: 'Test description',
    filters: { filter: 'done = false', filter_include_nulls: false },
    is_favorite: false,
    created: '2026-05-17T13:46:37+02:00',
    updated: '2026-05-17T13:46:37+02:00',
    ...overrides,
  };
}

describe('vikunja_filters tool', () => {
  let toolHandler: (args: { action: string; parameters: Record<string, unknown> }) => Promise<{
    content: Array<{ type: string; text: string }>;
  }>;
  let mockServer: MockServer;
  let mockAuthManager: AuthManager;

  beforeEach(() => {
    jest.clearAllMocks();

    mockAuthManager = new AuthManager();
    mockAuthManager.connect('http://test-api.com', 'test-token-12345678');

    mockServer = {
      tool: jest.fn() as jest.MockedFunction<(name: string, schema: any, handler: any) => void>,
    } as MockServer;

    registerFiltersTool(mockServer, mockAuthManager);

    const calls = (mockServer.tool as jest.Mock).mock.calls;
    if (calls.length > 0) {
      toolHandler = calls[0][3]; // Handler is the 4th argument (index 3)
    } else {
      throw new Error('Tool handler not found');
    }
  });

  describe('list action', () => {
    it('should list all saved filters', async () => {
      mockList.mockResolvedValue([
        fakeFilter({ id: 6, title: 'Filter 1', filters: { filter: 'done = false' } }),
        fakeFilter({ id: 2, title: 'Filter 2', filters: { filter: 'priority >= 3' } }),
      ]);

      const result = await toolHandler({ action: 'list', parameters: {} });

      const markdown = result.content[0].text;
      expect(markdown).toContain('## ✅ Success');
      expect(markdown).toContain('Found 2 saved filters');
      expect(markdown).toContain('**filters:*');
      expect(mockList).toHaveBeenCalledWith(mockAuthManager);
    });

    it('should report zero filters', async () => {
      mockList.mockResolvedValue([]);

      const result = await toolHandler({ action: 'list', parameters: {} });

      const markdown = result.content[0].text;
      expect(markdown).toContain('## ✅ Success');
      expect(markdown).toContain('Found 0 saved filters');
    });
  });

  describe('get action', () => {
    it('should get a specific filter', async () => {
      mockGet.mockResolvedValue(fakeFilter({ id: 6, title: 'Test Filter' }));

      const result = await toolHandler({ action: 'get', parameters: { id: '6' } });

      const markdown = result.content[0].text;
      expect(markdown).toContain('## ✅ Success');
      expect(markdown).toContain('Retrieved filter');
      expect(markdown).toContain('**filter:*');
      expect(mockGet).toHaveBeenCalledWith(mockAuthManager, 6);
    });

    it('should return error for a non-existent filter', async () => {
      mockGet.mockRejectedValue(new MCPError(ErrorCode.NOT_FOUND, 'Saved filter 99 not found'));

      const result = await toolHandler({ action: 'get', parameters: { id: '99' } });

      const markdown = result.content[0].text;
      const parsed = parseMarkdown(markdown);
      expect(parsed.hasHeading(2, /❌ Error/)).toBe(true);
      expect(markdown).toContain('not found');
    });

    it('should reject a non-integer filter id', async () => {
      const result = await toolHandler({ action: 'get', parameters: { id: 'not-a-uuid-here' } });

      const markdown = result.content[0].text;
      const parsed = parseMarkdown(markdown);
      expect(parsed.hasHeading(2, /❌ Error/)).toBe(true);
      expect(markdown).toContain('Invalid saved filter id');
      expect(mockGet).not.toHaveBeenCalled();
    });
  });

  describe('create action', () => {
    it('should create a new filter from a filter string', async () => {
      mockCreate.mockResolvedValue(fakeFilter({ title: 'New Filter', filters: { filter: 'priority >= 4' } }));

      const result = await toolHandler({
        action: 'create',
        parameters: {
          name: 'New Filter',
          description: 'A new filter',
          filter: 'priority >= 4',
          is_favorite: true,
        },
      });

      const markdown = result.content[0].text;
      expect(markdown).toContain('## ✅ Success');
      expect(markdown).toContain('saved successfully');
      expect(mockCreate).toHaveBeenCalledWith(mockAuthManager, {
        title: 'New Filter',
        filter: 'priority >= 4',
        description: 'A new filter',
        isFavorite: true,
      });
    });

    it('should build the filter from a filters object', async () => {
      mockCreate.mockResolvedValue(fakeFilter());

      const result = await toolHandler({
        action: 'create',
        parameters: {
          title: 'High Priority Tasks',
          filters: {
            filter_by: ['priority'],
            filter_value: ['5'],
            filter_comparator: ['>='],
            filter_concat: '',
          },
        },
      });

      const markdown = result.content[0].text;
      expect(markdown).toContain('## ✅ Success');
      expect(mockCreate).toHaveBeenCalledWith(
        mockAuthManager,
        expect.objectContaining({ filter: 'priority >= 5' }),
      );
    });

    it('should handle multiple conditions in a filters object', async () => {
      mockCreate.mockResolvedValue(fakeFilter());

      await toolHandler({
        action: 'create',
        parameters: {
          title: 'Complex Filter',
          filters: {
            filter_by: ['priority', 'done'],
            filter_value: ['3', 'false'],
            filter_comparator: ['>=', '='],
            filter_concat: '&&',
          },
        },
      });

      expect(mockCreate).toHaveBeenCalledWith(
        mockAuthManager,
        expect.objectContaining({ filter: '(priority >= 3 && done = false)' }),
      );
    });

    it('should skip empty values in a filters object', async () => {
      mockCreate.mockResolvedValue(fakeFilter());

      await toolHandler({
        action: 'create',
        parameters: {
          title: 'Filter with empty values',
          filters: {
            filter_by: ['priority', 'done', 'title'],
            filter_value: ['3', '', 'test'],
            filter_comparator: ['>=', '=', 'like'],
            filter_concat: '&&',
          },
        },
      });

      expect(mockCreate).toHaveBeenCalledWith(
        mockAuthManager,
        expect.objectContaining({ filter: '(priority >= 3 && title like "test")' }),
      );
    });

    it('should handle OR conditions in a filters object', async () => {
      mockCreate.mockResolvedValue(fakeFilter());

      await toolHandler({
        action: 'create',
        parameters: {
          title: 'OR Filter',
          filters: {
            filter_by: ['priority', 'priority'],
            filter_value: ['5', '1'],
            filter_comparator: ['=', '='],
            filter_concat: '||',
          },
        },
      });

      expect(mockCreate).toHaveBeenCalledWith(
        mockAuthManager,
        expect.objectContaining({ filter: '(priority = 5 || priority = 1)' }),
      );
    });

    it('should use name when both name and title are provided', async () => {
      mockCreate.mockResolvedValue(fakeFilter());

      await toolHandler({
        action: 'create',
        parameters: {
          name: 'Name takes precedence',
          title: 'This title is ignored',
          filter: 'done = false',
        },
      });

      expect(mockCreate).toHaveBeenCalledWith(
        mockAuthManager,
        expect.objectContaining({ title: 'Name takes precedence' }),
      );
    });

    it('should use title when name is not provided', async () => {
      mockCreate.mockResolvedValue(fakeFilter());

      await toolHandler({
        action: 'create',
        parameters: { title: 'Title is used', filter: 'done = false' },
      });

      expect(mockCreate).toHaveBeenCalledWith(
        mockAuthManager,
        expect.objectContaining({ title: 'Title is used' }),
      );
    });

    it('should error when neither name nor title is provided', async () => {
      const result = await toolHandler({
        action: 'create',
        parameters: { filter: 'done = false' },
      });

      const markdown = result.content[0].text;
      const parsed = parseMarkdown(markdown);
      expect(parsed.hasHeading(2, /❌ Error/)).toBe(true);
      expect(markdown).toContain('Either name or title must be provided');
      expect(mockCreate).not.toHaveBeenCalled();
    });

    it('should error when no filter conditions are provided', async () => {
      const result = await toolHandler({
        action: 'create',
        parameters: {
          title: 'Empty Filter',
          filters: {
            filter_by: [],
            filter_value: [],
            filter_comparator: [],
            filter_concat: '',
          },
        },
      });

      const markdown = result.content[0].text;
      const parsed = parseMarkdown(markdown);
      expect(parsed.hasHeading(2, /❌ Error/)).toBe(true);
      expect(markdown).toContain('No filter conditions provided');
    });

    it('should surface a create failure as an error', async () => {
      mockCreate.mockRejectedValue(
        new MCPError(ErrorCode.API_ERROR, 'Vikunja REST request failed (PUT /filters): HTTP 500'),
      );

      const result = await toolHandler({
        action: 'create',
        parameters: { name: 'Doomed', filter: 'done = false' },
      });

      const markdown = result.content[0].text;
      const parsed = parseMarkdown(markdown);
      expect(parsed.hasHeading(2, /❌ Error/)).toBe(true);
      expect(markdown).toContain('HTTP 500');
    });
  });

  describe('update action', () => {
    it('should update an existing filter', async () => {
      mockUpdate.mockResolvedValue(
        fakeFilter({ title: 'Updated', description: 'Now with description' }),
      );

      const result = await toolHandler({
        action: 'update',
        parameters: { id: '6', name: 'Updated', description: 'Now with description' },
      });

      const markdown = result.content[0].text;
      expect(markdown).toContain('## ✅ Success');
      expect(markdown).toContain('updated successfully');
      expect(mockUpdate).toHaveBeenCalledWith(mockAuthManager, 6, {
        title: 'Updated',
        description: 'Now with description',
      });
    });

    it('should update only the filter expression when only filter is given', async () => {
      mockUpdate.mockResolvedValue(fakeFilter({ filters: { filter: 'priority > 3' } }));

      await toolHandler({
        action: 'update',
        parameters: { id: '6', filter: 'priority > 3' },
      });

      expect(mockUpdate).toHaveBeenCalledWith(mockAuthManager, 6, { filter: 'priority > 3' });
    });

    it('should ignore undefined fields when updating', async () => {
      mockUpdate.mockResolvedValue(fakeFilter({ description: 'New description' }));

      await toolHandler({
        action: 'update',
        parameters: {
          id: '6',
          name: undefined,
          description: 'New description',
          filter: undefined,
        },
      });

      expect(mockUpdate).toHaveBeenCalledWith(mockAuthManager, 6, {
        description: 'New description',
      });
    });

    it('should error when id is missing', async () => {
      const result = await toolHandler({
        action: 'update',
        parameters: { name: 'Updated name' },
      });

      const markdown = result.content[0].text;
      const parsed = parseMarkdown(markdown);
      expect(parsed.hasHeading(2, /❌ Error/)).toBe(true);
      expect(markdown).toContain('id');
    });
  });

  describe('delete action', () => {
    it('should delete an existing filter', async () => {
      mockGet.mockResolvedValue(fakeFilter({ id: 6, title: 'To Delete' }));
      mockDelete.mockResolvedValue();

      const result = await toolHandler({ action: 'delete', parameters: { id: '6' } });

      const markdown = result.content[0].text;
      expect(markdown).toContain('## ✅ Success');
      expect(markdown).toContain('Filter "To Delete" deleted successfully');
      expect(mockDelete).toHaveBeenCalledWith(mockAuthManager, 6);
    });

    it('should return error for a non-existent filter', async () => {
      mockGet.mockRejectedValue(new MCPError(ErrorCode.NOT_FOUND, 'Saved filter 99 not found'));

      const result = await toolHandler({ action: 'delete', parameters: { id: '99' } });

      const markdown = result.content[0].text;
      const parsed = parseMarkdown(markdown);
      expect(parsed.hasHeading(2, /❌ Error/)).toBe(true);
      expect(markdown).toContain('not found');
      expect(mockDelete).not.toHaveBeenCalled();
    });
  });

  describe('build action', () => {
    it('should build a filter from conditions', async () => {
      const result = await toolHandler({
        action: 'build',
        parameters: {
          conditions: [
            { field: 'done', operator: '=', value: false },
            { field: 'priority', operator: '>=', value: 3 },
          ],
          groupOperator: '&&',
        },
      });

      const markdown = result.content[0].text;
      expect(markdown).toContain('## ✅ Success');
      expect(markdown).toContain('Filter built successfully');
      expect(markdown).toContain('**filter:*');
    });

    it('should error on an unknown condition field', async () => {
      const result = await toolHandler({
        action: 'build',
        parameters: {
          conditions: [{ field: 'bogus_field', operator: '=', value: 1 }],
        },
      });

      const markdown = result.content[0].text;
      const parsed = parseMarkdown(markdown);
      expect(parsed.hasHeading(2, /❌ Error/)).toBe(true);
    });
  });

  describe('validate action', () => {
    it('should reject empty filter strings', async () => {
      const result = await toolHandler({
        action: 'validate',
        parameters: { filter: '' },
      });

      const markdown = result.content[0].text;
      const parsed = parseMarkdown(markdown);
      expect(parsed.hasHeading(2, /❌ Error/)).toBe(true);
      expect(markdown).toContain('Invalid');
    });
  });

  describe('error handling', () => {
    it('should handle an invalid action', async () => {
      const result = await toolHandler({ action: 'invalid', parameters: {} });

      const markdown = result.content[0].text;
      const parsed = parseMarkdown(markdown);
      expect(parsed.hasHeading(2, /❌ Error/)).toBe(true);
      expect(markdown).toContain('Unknown action');
    });

    it('should handle validation errors for missing create fields', async () => {
      const result = await toolHandler({
        action: 'create',
        parameters: { description: 'Missing name and filter' },
      });

      const markdown = result.content[0].text;
      const parsed = parseMarkdown(markdown);
      expect(parsed.hasHeading(2, /❌ Error/)).toBe(true);
    });

    it('should handle non-Error exceptions', async () => {
      mockList.mockRejectedValue('string error');

      const result = await toolHandler({ action: 'list', parameters: {} });

      const markdown = result.content[0].text;
      const parsed = parseMarkdown(markdown);
      expect(parsed.hasHeading(2, /❌ Error/)).toBe(true);
      expect(markdown).toContain('string error');
    });
  });
});
