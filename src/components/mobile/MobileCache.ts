// Refresh insertion order on reads so recently reopened documents survive eviction.
export class MobileCache<K, V> extends Map<K, V> {
  constructor(private readonly limit: number, private readonly dispose?: (value: V) => void) {
    super();
  }

  override get(key: K): V | undefined {
    const value = super.get(key);
    if (value !== undefined) {
      super.delete(key);
      super.set(key, value);
    }
    return value;
  }

  override set(key: K, value: V): this {
    if (super.get(key) === value && this.has(key)) {
      super.delete(key);
    } else {
      this.delete(key);
    }
    super.set(key, value);
    if (this.size > this.limit) this.delete(this.keys().next().value!);
    return this;
  }

  override delete(key: K): boolean {
    const value = super.get(key);
    if (value !== undefined) this.dispose?.(value);
    return super.delete(key);
  }

  override clear(): void {
    const dispose = this.dispose;
    if (dispose) this.forEach(value => dispose(value));
    super.clear();
  }
}
