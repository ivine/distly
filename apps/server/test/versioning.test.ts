import { describe, expect, test } from 'bun:test';
import { compareBuildNumbers, compareVersions, nextBuildNumber } from '../src/versioning';

describe('M1.T2 版本与构建号规则', () => {
  test('语义化版本与预发布排序', () => {
    expect(compareVersions('1.10.0', '1.9.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '1.0.0-beta.2')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-beta.10', '1.0.0-beta.2')).toBeGreaterThan(0);
    expect(compareVersions('2.0', '1.9')).toBeGreaterThan(0);
  });

  test('多段与纯数字构建号排序', () => {
    expect(compareBuildNumbers('1.2.10', '1.2.9')).toBeGreaterThan(0);
    expect(compareBuildNumbers('105', '99')).toBeGreaterThan(0);
    expect(compareBuildNumbers('101', '99')).toBeGreaterThan(0);
  });

  test('下一构建号跳过占用与墓碑，缺失纯数字时从 1 开始', () => {
    expect(nextBuildNumber(['100', '101', '105'])).toBe('106');
    expect(nextBuildNumber(['105'], new Set(['106', '107']))).toBe('108');
    expect(nextBuildNumber(['beta'])).toBe('1');
  });
});
