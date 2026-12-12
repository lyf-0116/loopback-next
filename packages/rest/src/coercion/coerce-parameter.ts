// Copyright IBM Corp. and LoopBack contributors 2018,2019. All Rights Reserved.
// Node module: @loopback/rest
// This file is licensed under the MIT License.
// License text available at https://opensource.org/licenses/MIT

import {
  isReferenceObject,
  ParameterObject,
  ReferenceObject,
  SchemaObject,
} from '@loopback/openapi-v3';
import debugModule from 'debug';
import {
  RestHttpErrors,
  validateValueAgainstSchema,
  ValueValidationOptions,
} from '../';
import {parseJson, sanitizeJsonParse} from '../parse-json';
import {ValidationOptions} from '../types';
import {DEFAULT_AJV_VALIDATION_OPTIONS} from '../validation/ajv-factory.provider';
import {
  DateCoercionOptions,
  getOAIPrimitiveType,
  IntegerCoercionOptions,
  isEmpty,
  isFalse,
  isTrue,
  isValidDateTime,
  matchDateFormat,
} from './utils';
import {Validator} from './validator';
const isRFC3339 = require('validator/lib/isRFC3339');
const debug = debugModule('loopback:rest:coercion');

/**
 * Coerce the http raw data to a JavaScript type data of a parameter
 * according to its OpenAPI schema specification.
 *
 * @param data - The raw data get from http request
 * @param schema - The parameter's schema defined in OpenAPI specification
 * @param options - The ajv validation options
 */
export async function coerceParameter(
  data: unknown,
  spec: ParameterObject,
  options?: ValueValidationOptions,
) {
  const schema = extractSchemaFromSpec(spec);

  if (!schema || isReferenceObject(schema)) {
    debug(
      'The parameter with schema %s is not coerced since schema' +
        'dereference is not supported yet.',
      schema,
    );
    return data;
  }
  const OAIType = getOAIPrimitiveType(schema.type, schema.format);
  const validator = new Validator({parameterSpec: spec});

  validator.validateParamBeforeCoercion(data);
  if (data === undefined) return data;

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let result: any = data;

  switch (OAIType) {
    case 'byte':
      result = coerceBuffer(data, spec);
      break;
    case 'date':
      result = coerceDatetime(data, spec, {dateOnly: true});
      break;
    case 'date-time':
      result = coerceDatetime(data, spec);
      break;
    case 'float':
    case 'double':
    case 'number':
      result = coerceNumber(data, spec);
      break;
    case 'long':
      result = coerceInteger(data, spec, {isLong: true});
      break;
    case 'integer':
      result = coerceInteger(data, spec);
      break;
    case 'boolean':
      result = coerceBoolean(data, spec);
      break;
    case 'object':
      result = await coerceObject(data, spec, options);
      break;
    case 'string':
    case 'password':
      result = coerceString(data, spec);
      break;
    case 'array':
      result = await coerceArray(data, spec, options);
      break;
  }

  if (result != null) {
    // For date/date-time/byte, we need to pass the raw string value to AJV
    if (OAIType === 'date' || OAIType === 'date-time' || OAIType === 'byte') {
      await validateParam(spec, data, options, schema);
      return result;
    }

    result = await validateParam(spec, result, options, schema);
  }
  return result;
}

function coerceString(data: unknown, spec: ParameterObject) {
  if (typeof data !== 'string')
    throw RestHttpErrors.invalidData(data, spec.name);

  debug('data of type string is coerced to %s', data);
  return data;
}

function coerceBuffer(data: unknown, spec: ParameterObject) {
  if (typeof data !== 'string')
    throw RestHttpErrors.invalidData(data, spec.name);
  return Buffer.from(data, 'base64');
}

function coerceDatetime(
  data: unknown,
  spec: ParameterObject,
  options?: DateCoercionOptions,
) {
  if (typeof data !== 'string' || isEmpty(data))
    throw RestHttpErrors.invalidData(data, spec.name);

  if (options?.dateOnly) {
    if (!matchDateFormat(data))
      throw RestHttpErrors.invalidData(data, spec.name);
  } else {
    if (!isRFC3339(data)) throw RestHttpErrors.invalidData(data, spec.name);
  }

  const coercedDate = new Date(data);
  if (!isValidDateTime(coercedDate))
    throw RestHttpErrors.invalidData(data, spec.name);
  return coercedDate;
}

function coerceNumber(data: unknown, spec: ParameterObject) {
  if (typeof data === 'number') {
    if (!Number.isFinite(data))
      throw RestHttpErrors.invalidData(data, spec.name);
    return data;
  }

  if (typeof data !== 'string' || isEmpty(data))
    throw RestHttpErrors.invalidData(data, spec.name);

  const coercedNum = Number(data);
  if (!Number.isFinite(coercedNum))
    throw RestHttpErrors.invalidData(data, spec.name);

  debug('data of type number is coerced to %s', coercedNum);
  return coercedNum;
}

function coerceInteger(
  data: unknown,
  spec: ParameterObject,
  options?: IntegerCoercionOptions,
) {
  if (typeof data === 'number') {
    if (!Number.isFinite(data))
      throw RestHttpErrors.invalidData(data, spec.name);
  } else if (typeof data !== 'string' || isEmpty(data)) {
    throw RestHttpErrors.invalidData(data, spec.name);
  }

  const coercedInt = typeof data === 'number' ? data : Number(data);
  if (!Number.isFinite(coercedInt))
    throw RestHttpErrors.invalidData(data, spec.name);

  if (options?.isLong) {
    if (!Number.isInteger(coercedInt))
      throw RestHttpErrors.invalidData(data, spec.name);
  } else {
    if (!Number.isSafeInteger(coercedInt))
      throw RestHttpErrors.invalidData(data, spec.name);
  }

  debug('data of type integer is coerced to %s', coercedInt);
  return coercedInt;
}

function coerceBoolean(data: unknown, spec: ParameterObject) {
  if (typeof data === 'boolean') return data;
  if (typeof data === 'number' && (data === 0 || data === 1)) {
    return data === 1;
  }
  if (typeof data !== 'string' || isEmpty(data))
    throw RestHttpErrors.invalidData(data, spec.name);
  if (isTrue(data)) return true;
  if (isFalse(data)) return false;
  throw RestHttpErrors.invalidData(data, spec.name);
}

async function coerceObject(
  input: unknown,
  spec: ParameterObject,
  options?: ValidationOptions,
) {
  const data = parseJsonIfNeeded(input, spec, options);

  if (data == null) {
    // Skip any further checks and coercions, nothing we can do with `undefined`
    return data;
  }

  if (typeof data !== 'object' || Array.isArray(data))
    throw RestHttpErrors.invalidData(input, spec.name);

  return data;
}

async function coerceArray(
  data: unknown,
  spec: ParameterObject,
  options?: ValidationOptions,
) {
  if (data == null) return data;

  if (
    typeof data === 'string' &&
    spec.in === 'query' &&
    spec.content?.['application/json']
  ) {
    return parseJsonIfNeeded(data, spec, options);
  }

  // Query array parameters are parsed by `qs` either as a single string
  // (`ids=1,2,3`) or as an array of strings (`ids=1&ids=2&ids=3`). Normalize
  // both representations to an array so the same value always reaches the
  // controller with the same runtime type.
  if (Array.isArray(data)) {
    return data.flatMap(item => splitCommaSeparatedArrayItem(item));
  }
  if (typeof data === 'string') {
    return splitCommaSeparatedArrayItem(data);
  }
  if (typeof data === 'number' || typeof data === 'boolean') {
    return [data];
  }

  return data;
}

function splitCommaSeparatedArrayItem(item: unknown): unknown[] {
  if (typeof item !== 'string') return [item];
  if (!item.includes(',')) return [item];
  return item.split(',').map(value => value.trim());
}

function validateParam(
  spec: ParameterObject,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  data: any,
  options: ValidationOptions = DEFAULT_AJV_VALIDATION_OPTIONS,
  schema: SchemaObject | ReferenceObject | undefined = extractSchemaFromSpec(
    spec,
  ),
) {
  if (schema) {
    // Apply coercion based on properties defined by spec.schema
    return validateValueAgainstSchema(
      data,
      schema,
      {},
      {...options, coerceTypes: true, source: 'parameter', name: spec.name},
    );
  }
  return data;
}

/**
 * Extract the schema from an OpenAPI parameter specification. If the root level
 * one not found, search from media type 'application/json'.
 *
 * @param spec The parameter specification
 */
function extractSchemaFromSpec(
  spec: ParameterObject,
): SchemaObject | ReferenceObject | undefined {
  let schema = spec.schema;

  // If a query parameter is a url encoded Json object,
  // the schema is defined under content['application/json']
  if (!schema && spec.in === 'query') {
    schema = spec.content?.['application/json']?.schema;
  }

  // Support parameters described using the OpenAPI 2 style, where simple
  // schema keywords are placed directly on the parameter object.
  if (!schema) {
    const legacy = spec as ParameterObject & Record<string, unknown>;
    if (typeof legacy.type === 'string') {
      const legacySchema: Record<string, unknown> = {};
      for (const key of [
        'type',
        'format',
        'items',
        'default',
        'maximum',
        'exclusiveMaximum',
        'minimum',
        'exclusiveMinimum',
        'maxLength',
        'minLength',
        'pattern',
        'maxItems',
        'minItems',
        'uniqueItems',
        'enum',
        'multipleOf',
      ]) {
        if (key in legacy) legacySchema[key] = legacy[key];
      }
      schema = legacySchema as SchemaObject;
    }
  }

  return schema;
}

function parseJsonIfNeeded(
  data: unknown,
  spec: ParameterObject,
  options?: ValidationOptions,
): unknown {
  if (typeof data !== 'string') return data;

  if (spec.in !== 'query' || (spec.in === 'query' && !spec.content)) {
    debug(
      'Skipping JSON.parse, argument %s is not a url encoded json object query parameter (since content field is missing in parameter schema)',
      spec.name,
    );
    return data;
  }

  if (data === '') {
    debug('Converted empty string to object value `undefined`');
    return undefined;
  }

  try {
    const result = parseJson(
      data,
      sanitizeJsonParse(undefined, options?.prohibitedKeys),
    );
    debug('Parsed parameter %s as %j', spec.name, result);
    return result;
  } catch (err) {
    debug('Cannot parse %s value %j as JSON: %s', spec.name, data, err.message);
    throw RestHttpErrors.invalidData(data, spec.name, {
      details: {
        syntaxError: err.message,
      },
    });
  }
}
