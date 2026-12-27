/*
 * SPDX-License-Identifier: BSD-3-Clause
 * SPDX-FileCopyrightText: Copyright (c) 2026, FreeOCD. All Rights Reserved.
 */

/**
 * Zod schema for `TargetDefinition`. Used by:
 *   - `validate_target_definition` MCP tool (runtime check for AI-generated
 *     target JSON).
 *   - CI `npm run lint:targets` script (statically validates every bundled
 *     target JSON).
 *
 * Keep the schema permissive enough to accept future platforms (STM32,
 * RP2040, ESP32, NXP, ...) by using a string union for `flashController.type`
 * and an open `quirks` map.
 */

import { z } from 'zod/v3';

export const TARGET_ID_PATTERN = /^[a-z0-9_]+\/[a-z0-9_]+\/[a-z0-9_]+$/u;

const hexString = z
  .string()
  .regex(/^0x[0-9a-fA-F]+$/u, 'Expected a hex string like "0x12345678".');

const flashControllerRegister = z
  .object({
    offset: hexString,
    enableValue: hexString.optional()
  })
  .passthrough();

const flashController = z
  .object({
    type: z.string(),
    base: hexString,
    registers: z.record(z.string(), flashControllerRegister)
  })
  .passthrough();

const memoryRegion = z
  .object({
    address: hexString,
    size: hexString.optional(),
    workAreaSize: hexString.optional(),
    pageSize: hexString.optional()
  })
  .passthrough();

export const targetDefinitionSchema = z
  .object({
    // Target ids must be of the form "<namespace>/<family>/<name>" with exactly
    // three lowercase path segments. `TargetManager.save()` splits the id on
    // "/" and refuses anything else, so we enforce the same shape at schema
    // validation time for consistency with the published JSON Schema.
    id: z
      .string()
      .regex(
        TARGET_ID_PATTERN,
        'Target id must be "<namespace>/<family>/<name>" (exactly three path segments, lowercase snake_case).'
      ),
    name: z.string().min(1),
    platform: z.string().min(1),
    cpu: z.string().min(1),
    cputapid: hexString,
    ctrlAp: z
      .object({
        num: z.number().int().min(0).max(255),
        idr: hexString
      })
      .optional(),
    accessPort: z
      .object({
        type: z.enum(['mem-ap', 'ctrl-ap', 'apb-ap']),
        num: z.number().int().min(0).max(255),
        idr: hexString
      })
      .optional(),
    eraseAllStatus: z
      .object({
        ready: z.number().int(),
        readyToReset: z.number().int(),
        busy: z.number().int(),
        error: z.number().int()
      })
      .optional(),
    flashController,
    flash: memoryRegion,
    sram: memoryRegion,
    capabilities: z.array(z.string()).min(1),
    description: z.string().optional(),
    quirks: z.record(z.string(), z.unknown()).optional()
  })
  .passthrough()
  // `usbFilters` used to live in target JSONs but is now managed centrally
  // in `vendor/freeocd-web/public/targets/probe-filters.json`. Reject it at
  // runtime so the MCP `validate_target_definition` tool surfaces the same
  // error as `scripts/validate-targets.js` in CI.
  .superRefine((data, ctx) => {
    if (Object.prototype.hasOwnProperty.call(data, 'usbFilters')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['usbFilters'],
        message:
          '`usbFilters` is no longer allowed in target definitions — add the ' +
          'vendor ID to vendor/freeocd-web/public/targets/probe-filters.json instead'
      });
    }
  });

/** Compact JSON-Schema representation exposed via MCP Resources. */
export function targetDefinitionJsonSchema(): Record<string, unknown> {
  const memoryRegionSchema = {
    type: 'object',
    required: ['address'],
    properties: {
      address: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' },
      size: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' },
      pageSize: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' },
      workAreaSize: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' }
    }
  };
  return {
    $schema: 'http://json-schema.org/draft-07/schema#',
    title: 'FreeOCD Target Definition',
    type: 'object',
    propertyNames: { not: { const: 'usbFilters' } },
    required: [
      'id',
      'name',
      'platform',
      'cpu',
      'cputapid',
      'flashController',
      'flash',
      'sram',
      'capabilities'
    ],
    properties: {
      id: { type: 'string', pattern: TARGET_ID_PATTERN.source },
      name: { type: 'string', minLength: 1 },
      platform: {
        type: 'string',
        minLength: 1,
        examples: [
          'nordic',
          'stm32',
          'rp2040',
          'esp32',
          'nxp',
          'silicon_labs',
          'renesas'
        ]
      },
      cpu: {
        type: 'string',
        minLength: 1,
        examples: [
          'cortex-m0',
          'cortex-m0plus',
          'cortex-m3',
          'cortex-m4',
          'cortex-m7',
          'cortex-m33',
          'cortex-m55',
          'cortex-m85'
        ]
      },
      cputapid: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' },
      ctrlAp: {
        type: 'object',
        required: ['num', 'idr'],
        properties: {
          num: { type: 'integer', minimum: 0, maximum: 255 },
          idr: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' }
        }
      },
      accessPort: {
        type: 'object',
        required: ['type', 'num', 'idr'],
        properties: {
          type: { enum: ['mem-ap', 'ctrl-ap', 'apb-ap'] },
          num: { type: 'integer', minimum: 0, maximum: 255 },
          idr: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' }
        }
      },
      flashController: {
        type: 'object',
        required: ['type', 'base', 'registers'],
        properties: {
          type: {
            type: 'string',
            examples: ['rramc', 'nvmc', 'fmc', 'fpec', 'qspi']
          },
          base: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' },
          registers: {
            type: 'object',
            additionalProperties: {
              type: 'object',
              required: ['offset'],
              properties: {
                offset: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' },
                enableValue: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' }
              }
            }
          }
        }
      },
      eraseAllStatus: {
        type: 'object',
        required: ['ready', 'readyToReset', 'busy', 'error'],
        properties: {
          ready: { type: 'integer' },
          readyToReset: { type: 'integer' },
          busy: { type: 'integer' },
          error: { type: 'integer' }
        }
      },
      flash: memoryRegionSchema,
      sram: memoryRegionSchema,
      capabilities: {
        type: 'array',
        minItems: 1,
        items: {
          type: 'string',
          examples: ['flash', 'verify', 'recover', 'rtt', 'erase_page', 'mass_erase']
        }
      },
      description: { type: 'string' },
      quirks: { type: 'object' }
    }
  };
}
