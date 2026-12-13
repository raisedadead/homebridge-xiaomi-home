# TODO - Future Work

This document tracks deferred issues and improvements for the homebridge-xiaomi-home plugin.

---

## High Priority

### HSV Race Condition (#5-6)

**Problem:** When using the color picker in HomeKit, `setHue()` and `setSaturation()` are called in rapid succession.
Each method reads from `cachedState` for the other value, causing stale data issues.

**Example scenario:**

1. User drags color picker
2. HomeKit calls `setHue(180)` - reads `cachedState.saturation` (50)
3. HomeKit calls `setSaturation(80)` - reads `cachedState.hue` (still old value, not 180)
4. Result: Color is wrong because calls used stale values

**Affected files:**

- `src/devices/yeelight-color.ts:79-90` (setHue/setSaturation methods)

**Solution approaches:**

1. **Debouncing (Recommended):**

   ```typescript
   private pendingHSV: { hue?: number; sat?: number } = {};
   private hsvDebounceTimer: ReturnType<typeof setTimeout> | null = null;

   async setHue(hue: number): Promise<void> {
     this.pendingHSV.hue = Math.max(0, Math.min(360, hue));
     this.debouncedHSVUpdate();
   }

   async setSaturation(sat: number): Promise<void> {
     this.pendingHSV.sat = Math.max(0, Math.min(100, sat));
     this.debouncedHSVUpdate();
   }

   private debouncedHSVUpdate(): void {
     if (this.hsvDebounceTimer) clearTimeout(this.hsvDebounceTimer);
     this.hsvDebounceTimer = setTimeout(async () => {
       const hue = this.pendingHSV.hue ?? this.cachedState.hue;
       const sat = this.pendingHSV.sat ?? this.cachedState.saturation;
       await this.call('set_hsv', [hue, sat, 'smooth', 500]);
       this.cachedState.hue = hue;
       this.cachedState.saturation = sat;
       this.pendingHSV = {};
     }, 100); // 100ms debounce
   }
   ```

2. **Fetch fresh state before set:**
   - More accurate but adds latency
   - Network call for every color change

**Testing needed:**

- Manual test with color picker rapid movements
- Unit test with concurrent setHue/setSaturation calls

---

## Medium Priority

### setOn() Value Casting (#20)

**Problem:** `setOn(value: CharacteristicValue)` casts `value as boolean`, but HomeKit may send `0`/`1` for
compatibility with older accessories.

**Affected files:**

- `src/accessories/lightbulb.ts:143`

**Current code:**

```typescript
async setOn(value: CharacteristicValue): Promise<void> {
  await this.device.setPower(value as boolean);
}
```

**Fix:**

```typescript
async setOn(value: CharacteristicValue): Promise<void> {
  const power = value === true || value === 1;
  await this.device.setPower(power);
}
```

**Testing needed:**

- Test with `value = true`, `value = false`
- Test with `value = 1`, `value = 0`

---

### lightbulbAccessories Cleanup on Error (#18)

**Problem:** If `LightbulbAccessory` constructor fails partway through, the array `lightbulbAccessories` may contain
partial state, causing issues on shutdown cleanup.

**Affected files:**

- `src/platform.ts:95-103`

**Current code:**

```typescript
lightbulbAccessory = new LightbulbAccessory(this, accessory, device);
this.lightbulbAccessories.push(lightbulbAccessory);
```

**Fix:**

```typescript
try {
  lightbulbAccessory = new LightbulbAccessory(this, accessory, device);
  this.lightbulbAccessories.push(lightbulbAccessory);
} catch (error) {
  this.log.error(`Failed to create accessory for ${deviceConfig.name}:`, error);
  device.disconnect();
  this.devices.delete(uuid);
  continue;
}
```

---

## Completed

- [x] #8 - Polling backoff (exponential backoff implemented)
- [x] #11 - Schema required syntax (moved to top-level array)
- [x] #19, #23 - Replaced the unmaintained `miio` package with `src/miio.ts`
- [x] #21-22 - DRY violation (created YeelightColorDevice base class)

---

## Testing Gaps

The following areas need more test coverage:

1. **Integration tests with the fake miIO lamp from `tests/miio.spec.ts`:**
   - Device connection success/failure
   - State polling with various responses
   - Command execution with errors

2. **Platform tests:**
   - Device discovery with valid/invalid configs
   - Accessory caching/restoration
   - Stale accessory removal

3. **Edge case tests:**
   - Network timeout handling
   - Invalid device responses
   - Concurrent operations

4. **End-to-end tests:**
   - Full HomeKit characteristic flow
   - Color picker interactions
   - Power/brightness controls
