import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AuthManager } from '../auth/AuthManager';
import type { VikunjaClientFactory } from '../client/VikunjaClientFactory';
import { FilterBuilder, validateFilterExpression, parseFilterString } from '../utils/filters';
import type { FilterField, FilterOperator } from '../types/filters';
import { logger } from '../utils/logger';
import { createStandardResponse, ErrorCode, MCPError, type FilterValue } from '../types';
import { createValidationError } from '../utils/error-handler';
import { formatAorpAsMarkdown, createAorpErrorResponse } from '../utils/response-factory';
import {
  createSavedFilter,
  getSavedFilter,
  listSavedFilters,
  updateSavedFilter,
  deleteSavedFilter,
  parseSavedFilterId,
  type VikunjaSavedFilter,
} from '../utils/saved-filters';

/**
 * Schema for getting a filter
 */
const GetFilterSchema = z.object({
  id: z.string().describe('Filter ID'),
});

/**
 * Schema for creating a filter
 */
const CreateFilterSchema = z.object({
  name: z.string().optional().describe('Filter name'),
  title: z.string().optional().describe('Filter title (alias for name)'),
  description: z.string().optional().describe('Filter description'),
  filter: z.string().optional().describe('Filter query string'),
  filters: z.object({
    filter_by: z.array(z.string()).optional(),
    filter_value: z.array(z.string()).optional(),
    filter_comparator: z.array(z.string()).optional(),
    filter_concat: z.string().optional(),
  }).optional().describe('Filter conditions object'),
  is_favorite: z.boolean().optional().describe('Whether the filter is marked as favorite'),
}).refine(data => (data.name || data.title) && (data.filter || data.filters), {
  message: 'Either name or title must be provided, and either filter or filters must be provided'
});

/**
 * Schema for updating a filter
 */
const UpdateFilterSchema = z.object({
  id: z.string().describe('Filter ID'),
  name: z.string().optional().describe('New filter name'),
  description: z.string().optional().describe('New filter description'),
  filter: z.string().optional().describe('New filter query string'),
  is_favorite: z.boolean().optional().describe('Whether the filter is marked as favorite'),
});

/**
 * Schema for deleting a filter
 */
const DeleteFilterSchema = z.object({
  id: z.string().describe('Filter ID'),
});

/**
 * Schema for building a filter
 */
const BuildFilterSchema = z.object({
  conditions: z
    .array(
      z.object({
        field: z.enum([
          'done',
          'priority',
          'percentDone',
          'dueDate',
          'startDate',
          'endDate',
          'doneAt',
          'project',
          'assignees',
          'labels',
          'created',
          'updated',
          'title',
          'description',
        ] as const),
        operator: z.enum(['=', '!=', '>', '>=', '<', '<=', 'like', 'in', 'not in'] as const),
        value: z.union([
          z.string(),
          z.number(),
          z.boolean(),
          z.array(z.union([z.string(), z.number()])),
        ]),
      }),
    )
    .describe('Filter conditions'),
  groupOperator: z.enum(['&&', '||']).optional().describe('Operator to combine conditions'),
});

/**
 * Schema for validating a filter
 */
const ValidateFilterSchema = z.object({
  filter: z.string().describe('Filter query string to validate'),
});

/**
 * Projects a Vikunja saved filter onto the response shape used by this tool.
 *
 * Vikunja saved filters are user-global and have no project scope, so the
 * response carries the filter's own fields only. `id` is stringified to match
 * the `filterId` argument type accepted by the task-listing tools.
 */
function toResponseFilter(filter: VikunjaSavedFilter): {
  id: string;
  name: string;
  description: string;
  filter: string;
  isFavorite: boolean;
  created: string;
  updated: string;
} {
  return {
    id: String(filter.id),
    name: filter.title,
    description: filter.description,
    filter: filter.filters?.filter ?? '',
    isFavorite: filter.is_favorite,
    created: filter.created,
    updated: filter.updated,
  };
}

/**
 * Register filters tool
 */
export function registerFiltersTool(server: McpServer, authManager: AuthManager, _clientFactory?: VikunjaClientFactory): void {
  server.tool(
    'vikunja_filters',
    'Manage and build advanced filters for tasks and projects with validation',
    {
      action: z.enum(['list', 'get', 'create', 'update', 'delete', 'build', 'validate']),
      parameters: z.record(z.unknown()),
    },
    async ({ action, parameters }) => {
      logger.info(`Executing vikunja_filters action: ${action}`);

      try {
        switch (action) {
          case 'list': {
            // Saved filters are user-global in Vikunja; there is no project or
            // visibility scoping, so listing always returns every filter.
            const filters = await listSavedFilters(authManager);

            const response = createStandardResponse(
              'list-saved-filters',
              `Found ${filters.length} saved filter${filters.length !== 1 ? 's' : ''}`,
              {
                filters: filters.map(toResponseFilter),
              },
              { count: filters.length },
            );

            return {
              content: [
                {
                  type: 'text' as const,
                  text: formatAorpAsMarkdown(response), // createStandardResponse returns AORP object, format as markdown
                },
              ],
            };
          }

          case 'get': {
            const params = GetFilterSchema.parse(parameters);
            logger.debug(`Getting filter with id: ${params.id}`);

            const filter = await getSavedFilter(authManager, parseSavedFilterId(params.id));

            const response = createStandardResponse(
              'get-saved-filter',
              `Retrieved filter "${filter.title}"`,
              {
                filter: toResponseFilter(filter),
              },
            );

            return {
              content: [
                {
                  type: 'text' as const,
                  text: formatAorpAsMarkdown(response), // createStandardResponse returns AORP object, format as markdown
                },
              ],
            };
          }

          case 'create': {
            const params = CreateFilterSchema.parse(parameters);

            // Use title as name when name is not provided; schema validation
            // guarantees at least one of the two is a non-empty string.
            const name = params.name || params.title || '';
            logger.debug(`Creating filter with name: ${name}`);

            let filterString = params.filter;
            if (!filterString && params.filters) {
              const builder = new FilterBuilder();
              const { filter_by, filter_value, filter_comparator, filter_concat } = params.filters;

              if (filter_by && filter_value && filter_comparator) {
                // Collect all conditions first, then build the filter
                const conditions: Array<{field: FilterField, operator: FilterOperator, value: FilterValue}> = [];

                for (let i = 0; i < filter_by.length; i++) {
                  const field = filter_by[i];
                  const value = filter_value?.[i];
                  const comparator = filter_comparator?.[i];

                  if (!value || !field || !comparator) continue;

                  // Validate field and operator are valid enums
                  const validField = field as FilterField;
                  const validComparator = comparator as FilterOperator;

                  let typedValue: string | number | boolean = value;
                  if (validField === 'priority' || validField === 'percentDone') {
                    typedValue = Number(value);
                  } else if (validField === 'done') {
                    typedValue = value === 'true';
                  }

                  conditions.push({ field: validField, operator: validComparator, value: typedValue });
                }

                // Build filter with all conditions
                if (conditions.length > 0) {
                  const firstCondition = conditions[0];
                  if (firstCondition) {
                    builder.where(firstCondition.field, firstCondition.operator, firstCondition.value);
                  }

                  for (let i = 1; i < conditions.length; i++) {
                    const condition = conditions[i];
                    if (condition) {
                      if (filter_concat === '||') {
                        builder.or();
                      } else {
                        builder.and();
                      }
                      builder.where(condition.field, condition.operator, condition.value);
                    }
                  }
                }
              }

              filterString = builder.toString();
            }

            if (!filterString) {
              throw createValidationError('No filter conditions provided');
            }

            const filter = await createSavedFilter(authManager, {
              title: name,
              filter: filterString,
              ...(params.description !== undefined && { description: params.description }),
              ...(params.is_favorite !== undefined && { isFavorite: params.is_favorite }),
            });

            const response = createStandardResponse(
              'create-saved-filter',
              `Filter "${filter.title}" saved successfully`,
              {
                filter: toResponseFilter(filter),
              },
            );

            return {
              content: [
                {
                  type: 'text' as const,
                  text: formatAorpAsMarkdown(response), // createStandardResponse returns AORP object, format as markdown
                },
              ],
            };
          }

          case 'update': {
            const params = UpdateFilterSchema.parse(parameters);
            logger.debug(`Updating filter with id: ${params.id}`);

            const filter = await updateSavedFilter(authManager, parseSavedFilterId(params.id), {
              ...(params.name !== undefined && { title: params.name }),
              ...(params.description !== undefined && { description: params.description }),
              ...(params.filter !== undefined && { filter: params.filter }),
              ...(params.is_favorite !== undefined && { isFavorite: params.is_favorite }),
            });

            const affectedFields: string[] = [];
            if (params.name !== undefined) affectedFields.push('title');
            if (params.description !== undefined) affectedFields.push('description');
            if (params.filter !== undefined) affectedFields.push('filter');
            if (params.is_favorite !== undefined) affectedFields.push('is_favorite');

            const response = createStandardResponse(
              'update-saved-filter',
              `Filter "${filter.title}" updated successfully`,
              {
                filter: toResponseFilter(filter),
              },
              { affectedFields },
            );

            return {
              content: [
                {
                  type: 'text' as const,
                  text: formatAorpAsMarkdown(response), // createStandardResponse returns AORP object, format as markdown
                },
              ],
            };
          }

          case 'delete': {
            const params = DeleteFilterSchema.parse(parameters);
            logger.debug(`Deleting filter with id: ${params.id}`);

            const id = parseSavedFilterId(params.id);
            // Fetch first so the response can name the filter and a missing
            // filter surfaces as a clean NOT_FOUND.
            const filter = await getSavedFilter(authManager, id);
            await deleteSavedFilter(authManager, id);

            const response = createStandardResponse(
              'delete-saved-filter',
              `Filter "${filter.title}" deleted successfully`,
              { success: true },
            );

            return {
              content: [
                {
                  type: 'text' as const,
                  text: formatAorpAsMarkdown(response), // createStandardResponse returns AORP object, format as markdown
                },
              ],
            };
          }

          case 'build': {
            const params = BuildFilterSchema.parse(parameters);
            logger.debug(`Building filter from conditions`);

            const builder = new FilterBuilder();

            params.conditions.forEach((condition, index) => {
              if (index > 0 && params.groupOperator === '||') {
                builder.or();
              }
              builder.where(
                condition.field,
                condition.operator,
                condition.value,
              );
            });

            const filterString = builder.toString();

            const response = createStandardResponse(
              'build-filter',
              'Filter built successfully',
              {
                filter: filterString,
                valid: true,
                warnings: [],
              },
              { conditionCount: params.conditions.length },
            );

            return {
              content: [
                {
                  type: 'text' as const,
                  text: formatAorpAsMarkdown(response), // createStandardResponse returns AORP object, format as markdown
                },
              ],
            };
          }

          case 'validate': {
            const params = ValidateFilterSchema.parse(parameters);
            logger.debug(`Validating filter: ${params.filter}`);

            // Parse the filter string using our secure parser
            const parseResult = parseFilterString(params.filter);

            if (!parseResult.expression) {
              const errorMsg = parseResult.error?.message || 'Invalid filter syntax';
              throw createValidationError(`Invalid filter: ${errorMsg}`);
            }

            // Validate the parsed expression
            const validationResult = validateFilterExpression(parseResult.expression);

            const response = createStandardResponse('validate-filter',
              validationResult.valid ? 'Filter is valid' : 'Filter validation failed', {
              valid: validationResult.valid,
              warnings: validationResult.warnings || [],
              errors: validationResult.errors || [],
              filter: params.filter,
            });

            return {
              content: [
                {
                  type: 'text' as const,
                  text: formatAorpAsMarkdown(response), // createStandardResponse returns AORP object, format as markdown
                },
              ],
            };
          }

          default:
            throw new MCPError(ErrorCode.NOT_IMPLEMENTED, `Unknown action: ${action as string}`);
        }
      } catch (error) {
        logger.error(`Error in vikunja_filters tool:`, error);

        // Convert errors to proper AORP error responses for tests
        const operation =
          (action === 'get' || action === 'delete') &&
          error instanceof Error &&
          error.message.includes('not found')
            ? `${action}-saved-filter`
            : `${action}-filter`;

        const aorpErrorResult = createAorpErrorResponse(operation, error instanceof Error ? error.message : String(error));

        // Create compatibility result with required SimpleAorpResponse properties
      const compatibilityResult = {
        content: aorpErrorResult.content,
        immediate: {
          status: 'error' as const,
          key_insight: aorpErrorResult.content.split('\n')[0] || 'Error occurred',
          confidence: 0.0
        },
        summary: aorpErrorResult.content.split('\n')[0] || 'Error occurred',
        metadata: {
          timestamp: aorpErrorResult.metadata?.timestamp || new Date().toISOString(),
          operation: `${action}-filter`,
          success: false,
          ...(aorpErrorResult.metadata || {})
        }
      };

      return {
        content: [
          {
            type: 'text' as const,
            text: formatAorpAsMarkdown(compatibilityResult),
          },
        ],
      };
    }
  },
);
}
