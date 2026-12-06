import { Buffer } from "node:buffer";
import { EventEmitter } from "node:events";

import { describe, expect, it } from "@effect/vitest";
import { Cause, Effect, Fiber, Stream } from "effect";

import {
  VScopeFirmwareError,
  VScopeInvalidArgumentError,
  VScopeResponseTimeoutError,
  VScopeSessionClosedError,
  VScopeTransportError,
  VScopeUnexpectedResponseError,
} from "./errors";
import { openVScopeDevice } from "./device";
import {
  VScopeDeviceAlreadyOpenError,
  VScopeDeviceNotFoundError,
  VScopeSerial,
  makeVScopeSerialLayer,
} from "./manager";
import {
  ByteReader,
  ByteWriter,
  encodeVScopeFrame,
  VScopeFrameParseError,
  VScopeFrameParser,
  VSCOPE_FRAME_TIMEOUT_MILLIS,
  VScopeMessageType,
  VScopeState,
  VScopeStatusFlag,
  VScopeStatus,
  VScopeTriggerMode,
  vscopeCrc8,
  type VScopeEndianness,
  type VScopeState as VScopeStateValue,
  type VScopeTriggerMode as VScopeTriggerModeValue,
} from "./protocol";
import {
  listSerialPorts,
  makeSerialDriver,
  SerialCloseError,
  type SerialCallback,
  type SerialDriver,
  type SerialOpenOptions,
  type SerialPortLike,
} from "./transport";
import { VScopeEndianness as Endianness } from "./protocol";

describe("@vscope/serial protocol", () => {
  it.effect("encodes and parses split C-compatible frames", () =>
    Effect.gen(function* () {
      const encoded = yield* encodeVScopeFrame({
        type: VScopeMessageType.GetStatus,
        payload: Uint8Array.of(1, 2, 3),
      });
      const parser = new VScopeFrameParser();

      expect(parser.push(encoded.subarray(0, 2))).toEqual([]);
      const frames = parser.push(encoded.subarray(2));

      expect(frames).toEqual([
        {
          type: VScopeMessageType.GetStatus,
          payload: Uint8Array.of(1, 2, 3),
        },
      ]);
    }),
  );

  it.effect("resets stale partial frames using the firmware RX timeout", () =>
    Effect.gen(function* () {
      const encoded = yield* encodeVScopeFrame({
        type: VScopeMessageType.GetStatus,
        payload: Uint8Array.of(1, 2, 3),
      });
      const parser = new VScopeFrameParser();

      expect(parser.push(encoded.subarray(0, 2), 0)).toEqual([]);

      const frames = parser.push(encoded, VSCOPE_FRAME_TIMEOUT_MILLIS + 1);

      expect(frames).toEqual([
        {
          type: VScopeMessageType.GetStatus,
          payload: Uint8Array.of(1, 2, 3),
        },
      ]);
    }),
  );

  it.effect("reports complete frames with invalid CRC as parse events", () =>
    Effect.gen(function* () {
      const encoded = yield* encodeVScopeFrame({
        type: VScopeMessageType.GetStatus,
        payload: Uint8Array.of(1, 2, 3),
      });
      corruptCrc(encoded);
      const parser = new VScopeFrameParser();

      const events = parser.pushEvents(encoded);

      expect(events).toHaveLength(1);
      expect(events[0]?._tag).toBe("InvalidFrame");
      if (events[0]?._tag === "InvalidFrame") {
        expect(events[0].error).toBeInstanceOf(VScopeFrameParseError);
      }
    }),
  );

  it("reports CRC-valid frames with unknown message types as parse events", () => {
    const encoded = new Uint8Array([0xc8, 2, 0x06, 0]);
    encoded[encoded.byteLength - 1] = vscopeCrc8(encoded.subarray(2, encoded.byteLength - 1));
    const parser = new VScopeFrameParser();

    const events = parser.pushEvents(encoded);

    expect(events).toHaveLength(1);
    expect(events[0]?._tag).toBe("InvalidFrame");
    if (events[0]?._tag === "InvalidFrame") {
      expect(events[0].error.reason).toBe("Unknown message type 6");
    }
  });
});

describe("@vscope/serial device", () => {
  it.live("opens a vscope device and hydrates static firmware metadata", () =>
    Effect.gen(function* () {
      const firmware = fakeFirmware({
        path: "/dev/tty.vscope-a",
        deviceName: "scope-a",
        variables: ["voltage", "current", "speed", "torque", "temp", "phase"],
        rtLabels: ["kp", "ki"],
      });
      const driver = fakeDriver([firmware]);

      const device = yield* openVScopeDevice({
        path: "/dev/tty.vscope-a",
        baudRate: 115200,
        driver,
        requestTimeoutMillis: 1000,
      });

      expect(device.path).toBe("/dev/tty.vscope-a");
      expect(device.deviceName).toBe("scope-a");
      expect(device.info).toMatchObject({
        channelCount: 5,
        bufferSize: 1000,
        variableCount: 6,
        rtCount: 2,
        deviceName: "scope-a",
      });

      const metadata = yield* device.metadata;
      expect(metadata.variables).toEqual([
        "voltage",
        "current",
        "speed",
        "torque",
        "temp",
        "phase",
      ]);
      expect(metadata.rtLabels).toEqual(["kp", "ki"]);
      expect(metadata.channelMap).toEqual([0, 1, 2, 3, 4]);
      expect(firmware.controlSignals).toEqual({ dtr: true, rts: true });
    }),
  );

  it.live("maps trigger modes between wire values and shared semantic values", () =>
    Effect.gen(function* () {
      const driver = fakeDriver([
        fakeFirmware({
          path: "/dev/tty.vscope-trigger",
          deviceName: "scope-trigger",
        }),
      ]);

      const device = yield* openVScopeDevice({
        path: "/dev/tty.vscope-trigger",
        baudRate: 115200,
        driver,
        requestTimeoutMillis: 1000,
      });
      const trigger = yield* device.getTrigger;
      const updatedTrigger = yield* device.setTrigger({
        threshold: 1,
        channel: 1,
        mode: "rising",
      });

      expect(trigger.mode).toBe("disabled");
      expect(updatedTrigger.mode).toBe("rising");
    }),
  );

  it.live("implements manual trigger through SET_STATE acquiring", () =>
    Effect.gen(function* () {
      const firmware = fakeFirmware({
        path: "/dev/tty.vscope-manual-trigger",
        deviceName: "scope-manual-trigger",
      });
      const driver = fakeDriver([firmware]);

      const device = yield* openVScopeDevice({
        path: "/dev/tty.vscope-manual-trigger",
        baudRate: 115200,
        driver,
        requestTimeoutMillis: 1000,
      });

      yield* device.start;
      const status = yield* device.trigger;

      expect(status.state).toBe(VScopeState.Acquiring);
      expect(status.snapshotValid).toBe(false);
      expect(firmware.requestCount(VScopeMessageType.SetState)).toBe(2);
    }),
  );

  it.live("completes the device close signal when the opening scope is released", () =>
    Effect.gen(function* () {
      const firmware = fakeFirmware({
        path: "/dev/tty.vscope-scoped-close",
        deviceName: "scope-scoped-close",
      });
      const driver = fakeDriver([firmware]);
      let closed: Effect.Effect<void, unknown> | undefined;

      yield* Effect.scoped(
        Effect.gen(function* () {
          const device = yield* openVScopeDevice({
            path: "/dev/tty.vscope-scoped-close",
            baudRate: 115200,
            driver,
            requestTimeoutMillis: 1000,
          });
          closed = device.closed;
        }),
      );

      if (!closed) {
        throw new Error("Device close signal was not captured");
      }

      const result = yield* closed.pipe(
        Effect.as("closed"),
        Effect.timeoutOrElse({
          duration: "100 millis",
          orElse: () => Effect.succeed("timeout"),
        }),
      );

      expect(result).toBe("closed");
      expect(firmware.closeAttempts).toBe(1);
    }),
  );

  it.live("collects snapshot data across firmware-sized requests", () =>
    Effect.gen(function* () {
      const firmware = fakeFirmware({
        path: "/dev/tty.vscope-snapshot",
        deviceName: "scope-snapshot",
      });
      const driver = fakeDriver([firmware]);

      const device = yield* openVScopeDevice({
        path: "/dev/tty.vscope-snapshot",
        baudRate: 115200,
        driver,
        requestTimeoutMillis: 1000,
      });
      const bytes = yield* device.collectSnapshotBytes();

      expect(firmware.requestCount(VScopeMessageType.GetSnapshotData)).toBeGreaterThan(1);
      expect(bytes.byteLength).toBe(1000 * 5 * Float32Array.BYTES_PER_ELEMENT);

      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      expect(view.getFloat32(0, true)).toBe(0);
      expect(view.getFloat32(4, true)).toBe(1);
      expect(view.getFloat32((1000 * 5 - 1) * 4, true)).toBe(4999);
    }),
  );

  it.live("dispatches queued frame reads before the next snapshot chunk", () =>
    Effect.gen(function* () {
      const snapshotRequested = Promise.withResolvers<void>();
      const firmware = fakeFirmware({
        path: "/dev/tty.vscope-snapshot-fifo",
        deviceName: "scope-snapshot-fifo",
        snapshotResponseDelayMillis: 30,
        onRequest: (type) => {
          if (type === VScopeMessageType.GetSnapshotData) snapshotRequested.resolve();
        },
      });
      const device = yield* openVScopeDevice({
        path: firmware.path,
        baudRate: 115200,
        driver: fakeDriver([firmware]),
        requestTimeoutMillis: 1000,
      });
      const header = yield* device.getSnapshotHeader;
      const baseline = firmware.requestTypes.length;
      const snapshotFiber = yield* device.collectSnapshotBytes({ header }).pipe(Effect.forkChild);

      yield* Effect.promise(() => snapshotRequested.promise);
      expect(firmware.requestCount(VScopeMessageType.GetSnapshotData)).toBe(1);

      const frameFiber = yield* device.getFrame().pipe(Effect.forkChild);
      yield* Fiber.join(frameFiber);
      yield* Fiber.join(snapshotFiber);

      expect(
        firmware.requestTypes
          .slice(baseline)
          .filter(
            (type) =>
              type === VScopeMessageType.GetSnapshotData || type === VScopeMessageType.GetFrame,
          )
          .slice(0, 3),
      ).toEqual([
        VScopeMessageType.GetSnapshotData,
        VScopeMessageType.GetFrame,
        VScopeMessageType.GetSnapshotData,
      ]);
    }),
  );

  it.live("surfaces firmware errors as typed failures", () =>
    Effect.gen(function* () {
      const driver = fakeDriver([
        fakeFirmware({
          path: "/dev/tty.vscope-rt",
          deviceName: "scope-rt",
          rtLabels: ["gain"],
          failRtRead: true,
        }),
      ]);

      const device = yield* openVScopeDevice({
        path: "/dev/tty.vscope-rt",
        baudRate: 115200,
        driver,
        requestTimeoutMillis: 1000,
      });

      const exit = yield* Effect.exit(device.getRtValue(0));

      expect(exit._tag).toBe("Failure");
      if (exit._tag === "Failure") {
        const errors = exit.cause.reasons
          .filter((reason) => reason._tag === "Fail")
          .map((reason) => reason.error);

        expect(errors[0]).toBeInstanceOf(VScopeFirmwareError);
        expect(errors[0]).toMatchObject({
          _tag: "VScopeFirmwareError",
          status: VScopeStatus.Range,
        });
      }
    }),
  );

  it.live("rejects values that JavaScript would coerce on the wire", () =>
    Effect.gen(function* () {
      const driver = fakeDriver([
        fakeFirmware({
          path: "/dev/tty.vscope-validation",
          deviceName: "scope-validation",
        }),
      ]);

      const device = yield* openVScopeDevice({
        path: "/dev/tty.vscope-validation",
        baudRate: 115200,
        driver,
        requestTimeoutMillis: 1000,
      });

      const tooLongDuration = yield* Effect.exit(
        device.setTiming({ totalDurationSeconds: 214_748_365, preTriggerSeconds: 0 }),
      );
      const invalidTriggerMode = yield* Effect.exit(
        device.setTrigger({
          threshold: 0,
          channel: 0,
          // @ts-expect-error Exercise runtime validation with an invalid external value.
          mode: "edge",
        }),
      );

      for (const exit of [tooLongDuration, invalidTriggerMode]) {
        expect(exit._tag).toBe("Failure");
        if (exit._tag === "Failure") {
          const errors = exit.cause.reasons
            .filter((reason) => reason._tag === "Fail")
            .map((reason) => reason.error);
          expect(errors[0]).toBeInstanceOf(VScopeInvalidArgumentError);
        }
      }
    }),
  );

  it.live(
    "fails the device session after a response timeout so late frames cannot poison later requests",
    () =>
      Effect.gen(function* () {
        const lateFrameEmitted = Promise.withResolvers<void>();
        const driver = fakeDriver([
          fakeFirmware({
            path: "/dev/tty.vscope-timeout",
            deviceName: "scope-timeout",
            frameResponseDelayMillis: 20,
            onResponseReady: (type) => {
              if (type === VScopeMessageType.GetFrame) lateFrameEmitted.resolve();
            },
          }),
        ]);

        const device = yield* openVScopeDevice({
          path: "/dev/tty.vscope-timeout",
          baudRate: 115200,
          driver,
          requestTimeoutMillis: 5,
        });

        const timedOutFrame = yield* Effect.exit(device.getFrame());
        yield* Effect.promise(() => lateFrameEmitted.promise);
        const nextRequest = yield* Effect.exit(device.getStatus());

        expect(timedOutFrame._tag).toBe("Failure");
        if (timedOutFrame._tag === "Failure") {
          const errors = timedOutFrame.cause.reasons
            .filter((reason) => reason._tag === "Fail")
            .map((reason) => reason.error);
          expect(errors[0]).toBeInstanceOf(VScopeResponseTimeoutError);
        }

        expect(nextRequest._tag).toBe("Failure");
        if (nextRequest._tag === "Failure") {
          const errors = nextRequest.cause.reasons
            .filter((reason) => reason._tag === "Fail")
            .map((reason) => reason.error);
          expect(errors[0]).toBeInstanceOf(VScopeSessionClosedError);
        }
      }),
  );

  it.live("fails immediately when a valid response has the wrong message type", () =>
    Effect.gen(function* () {
      const driver = fakeDriver([
        fakeFirmware({
          path: "/dev/tty.vscope-wrong-response",
          deviceName: "scope-wrong-response",
          wrongResponseFor: VScopeMessageType.GetTiming,
        }),
      ]);

      const device = yield* openVScopeDevice({
        path: "/dev/tty.vscope-wrong-response",
        baudRate: 115200,
        driver,
        requestTimeoutMillis: 1000,
      });

      const result = yield* Effect.exit(device.getTiming);

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        const errors = result.cause.reasons
          .filter((reason) => reason._tag === "Fail")
          .map((reason) => reason.error);
        expect(errors[0]).toBeInstanceOf(VScopeUnexpectedResponseError);
      }
    }),
  );

  it.live("retries the same request after a CRC-corrupted response", () =>
    Effect.gen(function* () {
      const firmware = fakeFirmware({
        path: "/dev/tty.vscope-crc-retry",
        deviceName: "scope-crc-retry",
        corruptFirstResponsesFor: [VScopeMessageType.GetTiming],
      });
      const driver = fakeDriver([firmware]);

      const device = yield* openVScopeDevice({
        path: "/dev/tty.vscope-crc-retry",
        baudRate: 115200,
        driver,
        requestTimeoutMillis: 1000,
        retryAttempts: 1,
      });

      const timing = yield* device.getTiming;

      expect(timing).toEqual({ totalDurationSeconds: 0.05, preTriggerSeconds: 0 });
      expect(firmware.requestCount(VScopeMessageType.GetTiming)).toBe(2);
    }),
  );

  it.live("converts public timing seconds to firmware divider and pre-trigger samples", () =>
    Effect.gen(function* () {
      const firmware = fakeFirmware({
        path: "/dev/tty.vscope-timing-seconds",
        deviceName: "scope-timing-seconds",
      });
      const driver = fakeDriver([firmware]);

      const device = yield* openVScopeDevice({
        path: "/dev/tty.vscope-timing-seconds",
        baudRate: 115200,
        driver,
        requestTimeoutMillis: 1000,
      });

      const timing = yield* device.setTiming({
        totalDurationSeconds: 1,
        preTriggerSeconds: 0.25,
      });

      expect(timing).toEqual({ totalDurationSeconds: 1, preTriggerSeconds: 0.25 });
      expect(firmware.timing).toEqual({ divider: 20, preTrig: 250 });
    }),
  );

  it.live("does not retry a CRC-corrupted response when retryAttempts is 0", () =>
    Effect.gen(function* () {
      const firmware = fakeFirmware({
        path: "/dev/tty.vscope-poll-no-retry",
        deviceName: "scope-poll-no-retry",
        corruptFirstResponsesFor: [VScopeMessageType.GetFrame],
      });
      const driver = fakeDriver([firmware]);

      const device = yield* openVScopeDevice({
        path: "/dev/tty.vscope-poll-no-retry",
        baudRate: 115200,
        driver,
        requestTimeoutMillis: 1000,
        retryAttempts: 3,
      });

      const result = yield* Effect.exit(device.getFrame({ retryAttempts: 0 }));

      expect(result._tag).toBe("Failure");
      if (result._tag === "Failure") {
        const errors = result.cause.reasons
          .filter((reason) => reason._tag === "Fail")
          .map((reason) => reason.error);
        expect(errors[0]).toBeInstanceOf(VScopeFrameParseError);
      }
      expect(firmware.requestCount(VScopeMessageType.GetFrame)).toBe(1);
    }),
  );

  it.live("still closes the native transport after a read-side session failure", () =>
    Effect.gen(function* () {
      const firmware = fakeFirmware({
        path: "/dev/tty.vscope-read-error",
        deviceName: "scope-read-error",
        errorAfterOpenMillis: 20,
      });
      const driver = fakeDriver([firmware]);

      const device = yield* openVScopeDevice({
        path: "/dev/tty.vscope-read-error",
        baudRate: 115200,
        driver,
        requestTimeoutMillis: 1000,
      });

      const closedExit = yield* Effect.exit(device.closed);
      const closeExit = yield* Effect.exit(device.close);
      const closeAttempts = firmware.closeAttempts;

      expect(closedExit._tag).toBe("Failure");
      if (closedExit._tag === "Failure") {
        const errors = closedExit.cause.reasons
          .filter((reason) => reason._tag === "Fail")
          .map((reason) => reason.error);
        expect(errors[0]).toBeInstanceOf(VScopeTransportError);
      }
      expect(closeExit._tag).toBe("Success");
      expect(closeAttempts).toBe(1);
    }),
  );
});

describe("@vscope/serial ports", () => {
  it.effect("lists ports whose metadata fields are undefined", () =>
    Effect.gen(function* () {
      // serialport reports missing metadata as explicit undefined values, e.g. macOS debug-console.
      const driver: SerialDriver = {
        list: () =>
          Promise.resolve([
            {
              path: "/dev/tty.debug-console",
              manufacturer: undefined,
              serialNumber: undefined,
              pnpId: undefined,
              locationId: undefined,
              productId: undefined,
              vendorId: undefined,
            },
            { path: "/dev/tty.usbmodem1", manufacturer: "vscope", vendorId: "1234" },
          ]),
        open: () => {
          throw new Error("not used");
        },
      };

      const ports = yield* listSerialPorts(driver);

      expect(ports.map((port) => port.path)).toEqual([
        "/dev/tty.debug-console",
        "/dev/tty.usbmodem1",
      ]);
      expect(ports[1]?.manufacturer).toBe("vscope");
    }),
  );
});

describe("@vscope/serial manager", () => {
  it.live("manages devices by unambiguous serial paths", () => {
    const driver = fakeDriver([
      fakeFirmware({ path: "/dev/tty.vscope-a", deviceName: "same-name" }),
      fakeFirmware({ path: "/dev/tty.vscope-b", deviceName: "same-name" }),
    ]);

    return Effect.gen(function* () {
      const manager = yield* VScopeSerial;
      const first = yield* manager.openDevice({
        path: "/dev/tty.vscope-a",
        baudRate: 115200,
        requestTimeoutMillis: 1000,
      });
      const second = yield* manager.openDevice({
        path: "/dev/tty.vscope-b",
        baudRate: 115200,
        requestTimeoutMillis: 1000,
      });
      const duplicateExit = yield* Effect.exit(
        manager.openDevice({
          path: "/dev/tty.vscope-a",
          baudRate: 115200,
          requestTimeoutMillis: 1000,
        }),
      );

      expect(first.path).toBe("/dev/tty.vscope-a");
      expect(second.path).toBe("/dev/tty.vscope-b");
      expect(duplicateExit._tag).toBe("Failure");
      if (duplicateExit._tag === "Failure") {
        const errors = duplicateExit.cause.reasons
          .filter((reason) => reason._tag === "Fail")
          .map((reason) => reason.error);
        expect(errors[0]).toBeInstanceOf(VScopeDeviceAlreadyOpenError);
      }
    }).pipe(Effect.provide(makeVScopeSerialLayer({ driver })));
  });

  it.live("removes manager-owned devices when the returned device is closed", () => {
    const driver = fakeDriver([
      fakeFirmware({ path: "/dev/tty.vscope-managed", deviceName: "managed" }),
    ]);

    return Effect.gen(function* () {
      const manager = yield* VScopeSerial;
      const first = yield* manager.openDevice({
        path: "/dev/tty.vscope-managed",
        baudRate: 115200,
        requestTimeoutMillis: 1000,
      });
      yield* first.close;
      const afterClose = yield* manager.listDevices;
      const reopened = yield* manager.openDevice({
        path: "/dev/tty.vscope-managed",
        baudRate: 115200,
        requestTimeoutMillis: 1000,
      });

      expect(afterClose).toEqual([]);
      expect(reopened.path).toBe("/dev/tty.vscope-managed");
    }).pipe(Effect.provide(makeVScopeSerialLayer({ driver })));
  });

  it.live(
    "keeps manager entries registered but closes the stale handle when serial close fails",
    () => {
      const driver = fakeDriver([
        fakeFirmware({
          path: "/dev/tty.vscope-close-fail",
          deviceName: "close-fail",
          closeFailures: 1,
        }),
      ]);

      return Effect.gen(function* () {
        const manager = yield* VScopeSerial;
        const device = yield* manager.openDevice({
          path: "/dev/tty.vscope-close-fail",
          baudRate: 115200,
          requestTimeoutMillis: 1000,
        });
        const closeExit = yield* Effect.exit(device.close);
        const afterFailedClose = yield* manager.listDevices;
        const stateAfterFailedClose = yield* Effect.exit(device.getStatus());
        const retryExit = yield* Effect.exit(manager.removeDevice("/dev/tty.vscope-close-fail"));
        const afterRetry = yield* manager.listDevices;

        expect(closeExit._tag).toBe("Failure");
        if (closeExit._tag === "Failure") {
          const errors = closeExit.cause.reasons
            .filter((reason) => reason._tag === "Fail")
            .map((reason) => reason.error);
          expect(errors[0]).toBeInstanceOf(SerialCloseError);
        }

        expect(afterFailedClose).toHaveLength(1);
        expect(afterFailedClose[0]?.path).toBe("/dev/tty.vscope-close-fail");
        expect(stateAfterFailedClose._tag).toBe("Failure");
        // The failed close also fails the session, so the lost-device watcher may remove the
        // entry before the retry runs; either way the manager must end up empty.
        if (retryExit._tag === "Failure") {
          expect(Cause.squash(retryExit.cause)).toBeInstanceOf(VScopeDeviceNotFoundError);
        }
        expect(afterRetry).toEqual([]);
      }).pipe(Effect.provide(makeVScopeSerialLayer({ driver })));
    },
  );

  it.live("does not let stale device handles close a newer device on the same path", () => {
    const driver = fakeDriver([
      fakeFirmware({ path: "/dev/tty.vscope-stale", deviceName: "stale" }),
    ]);

    return Effect.gen(function* () {
      const manager = yield* VScopeSerial;
      const first = yield* manager.openDevice({
        path: "/dev/tty.vscope-stale",
        baudRate: 115200,
        requestTimeoutMillis: 1000,
      });
      yield* first.close;
      const second = yield* manager.openDevice({
        path: "/dev/tty.vscope-stale",
        baudRate: 115200,
        requestTimeoutMillis: 1000,
      });
      yield* first.close;
      const devices = yield* manager.listDevices;

      expect(second.path).toBe("/dev/tty.vscope-stale");
      expect(devices).toHaveLength(1);
      expect(devices[0]?.path).toBe("/dev/tty.vscope-stale");
    }).pipe(Effect.provide(makeVScopeSerialLayer({ driver })));
  });

  it.live("publishes DeviceLost and removes the entry on involuntary serial close", () => {
    const driver = fakeDriver([
      fakeFirmware({
        path: "/dev/tty.vscope-lost",
        deviceName: "lost",
        closeAfterOpenMillis: 20,
      }),
    ]);

    return Effect.gen(function* () {
      const manager = yield* VScopeSerial;
      const eventsFiber = yield* manager.events.pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const device = yield* manager.openDevice({
        path: "/dev/tty.vscope-lost",
        baudRate: 115200,
        requestTimeoutMillis: 1000,
      });
      const closedExit = yield* Effect.exit(device.closed);
      const events = yield* Fiber.join(eventsFiber);
      const devices = yield* manager.listDevices;

      expect(closedExit._tag).toBe("Failure");
      if (closedExit._tag === "Failure") {
        const errors = closedExit.cause.reasons
          .filter((reason) => reason._tag === "Fail")
          .map((reason) => reason.error);
        expect(errors[0]).toBeInstanceOf(VScopeTransportError);
      }

      expect(devices).toEqual([]);
      expect(events.map((event) => event._tag)).toEqual(["DeviceOpened", "DeviceLost"]);
      const lost = events[1];
      expect(lost?._tag).toBe("DeviceLost");
      if (lost?._tag === "DeviceLost") {
        expect(lost.device.path).toBe("/dev/tty.vscope-lost");
        expect(lost.cause).toBeInstanceOf(VScopeTransportError);
      }
    }).pipe(Effect.provide(makeVScopeSerialLayer({ driver })));
  });

  it.live("removes the entry when a close failure races with serial loss", () => {
    const driver = fakeDriver([
      fakeFirmware({
        path: "/dev/tty.vscope-close-race",
        deviceName: "close-race",
        closeFailures: 1,
        closeFailureEmitsClose: true,
      }),
    ]);

    return Effect.gen(function* () {
      const manager = yield* VScopeSerial;
      const eventsFiber = yield* manager.events.pipe(
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const device = yield* manager.openDevice({
        path: "/dev/tty.vscope-close-race",
        baudRate: 115200,
        requestTimeoutMillis: 1000,
      });
      const closeExit = yield* Effect.exit(device.close);
      const events = yield* Fiber.join(eventsFiber);
      const afterLost = yield* manager.listDevices;
      const reopened = yield* manager.openDevice({
        path: "/dev/tty.vscope-close-race",
        baudRate: 115200,
        requestTimeoutMillis: 1000,
      });

      expect(closeExit._tag).toBe("Failure");
      expect(events.map((event) => event._tag)).toEqual(["DeviceOpened", "DeviceLost"]);
      expect(afterLost).toEqual([]);
      expect(reopened.path).toBe("/dev/tty.vscope-close-race");
    }).pipe(Effect.provide(makeVScopeSerialLayer({ driver })));
  });
});

interface FakeFirmwareResponse {
  readonly requestType: VScopeMessageType;
  readonly bytes: Uint8Array;
  readonly delayMillis: number;
}

type FakeFirmwareResponseBody = Omit<FakeFirmwareResponse, "requestType">;

interface FakeFirmwareOptions {
  readonly path: string;
  readonly deviceName: string;
  readonly variables?: ReadonlyArray<string> | undefined;
  readonly rtLabels?: ReadonlyArray<string> | undefined;
  readonly endianness?: VScopeEndianness | undefined;
  readonly failRtRead?: boolean | undefined;
  readonly closeFailures?: number | undefined;
  readonly closeFailureEmitsClose?: boolean | undefined;
  readonly closeAfterOpenMillis?: number | undefined;
  readonly errorAfterOpenMillis?: number | undefined;
  readonly frameResponseDelayMillis?: number | undefined;
  readonly snapshotResponseDelayMillis?: number | undefined;
  readonly wrongResponseFor?: VScopeMessageType | undefined;
  readonly corruptFirstResponsesFor?: ReadonlyArray<VScopeMessageType> | undefined;
  readonly acquisitionStatusReads?: number | undefined;
  readonly snapshotValid?: boolean | undefined;
  readonly onRequest?: ((type: VScopeMessageType) => void) | undefined;
  readonly onResponseReady?: ((type: VScopeMessageType) => void) | undefined;
}

const fakeFirmware = (options: FakeFirmwareOptions): FakeFirmware => new FakeFirmware(options);

const fakeDriver = (devices: ReadonlyArray<FakeFirmware>): SerialDriver => {
  const byPath = new Map(devices.map((device) => [device.path, device]));

  class FakePort extends MemorySerialPort {
    static list(): Promise<ReadonlyArray<{ path: string; manufacturer: string }>> {
      return Promise.resolve(
        Array.from(byPath.values()).map((device) => ({
          path: device.path,
          manufacturer: "vscope-test",
        })),
      );
    }

    constructor(
      options: SerialOpenOptions & { readonly autoOpen?: boolean },
      callback?: SerialCallback,
    ) {
      const firmware = byPath.get(options.path);
      if (!firmware) {
        throw new Error(`No fake firmware for ${options.path}`);
      }
      super(options, firmware);
      if (options.autoOpen !== false) {
        this.open(callback);
      }
    }
  }

  return makeSerialDriver(FakePort);
};

class MemorySerialPort extends EventEmitter implements SerialPortLike {
  readonly path: string;
  readonly #firmware: FakeFirmware;
  #isOpen = false;

  constructor(options: SerialOpenOptions, firmware: FakeFirmware) {
    super();
    this.path = options.path;
    this.#firmware = firmware;
  }

  get isOpen(): boolean {
    return this.#isOpen;
  }

  open(callback?: SerialCallback): void {
    this.#isOpen = true;
    queueMicrotask(() => {
      this.emit("open");
      callback?.(undefined);
      if (this.#firmware.closeAfterOpenMillis !== undefined) {
        setTimeout(() => {
          if (!this.#isOpen) {
            return;
          }

          this.#isOpen = false;
          this.emit("close", null);
        }, this.#firmware.closeAfterOpenMillis);
      }
      if (this.#firmware.errorAfterOpenMillis !== undefined) {
        setTimeout(() => {
          if (this.#isOpen) {
            this.emit("error", new Error("read-side serial failure"));
          }
        }, this.#firmware.errorAfterOpenMillis);
      }
    });
  }

  set(
    options: { readonly dtr?: boolean; readonly rts?: boolean },
    callback?: SerialCallback,
  ): void {
    this.#firmware.controlSignals = {
      dtr: options.dtr ?? this.#firmware.controlSignals.dtr,
      rts: options.rts ?? this.#firmware.controlSignals.rts,
    };
    queueMicrotask(() => callback?.(undefined));
  }

  write(chunk: Uint8Array | Buffer, callback?: SerialCallback): boolean {
    const responses = this.#firmware.receive(Uint8Array.from(chunk));
    queueMicrotask(() => {
      for (const response of responses) {
        const emitResponse = () => {
          if (this.#isOpen) {
            this.emit("data", Buffer.from(response.bytes));
          }
          this.#firmware.responseReady(response.requestType);
        };

        if (response.delayMillis > 0) {
          setTimeout(emitResponse, response.delayMillis);
        } else {
          queueMicrotask(emitResponse);
        }
      }
      callback?.(undefined);
    });
    return true;
  }

  drain(callback?: SerialCallback): void {
    queueMicrotask(() => callback?.(undefined));
  }

  close(callback?: SerialCallback): void {
    const closeError = this.#firmware.nextCloseError();
    queueMicrotask(() => {
      if (closeError) {
        if (this.#firmware.closeFailureEmitsClose) {
          this.#isOpen = false;
          this.emit("close", closeError);
        }
        callback?.(closeError);
        return;
      }

      this.#isOpen = false;
      callback?.(undefined);
      this.emit("close", null);
    });
  }
}

class FakeFirmware {
  readonly path: string;
  readonly deviceName: string;
  readonly variables: ReadonlyArray<string>;
  readonly rtLabels: ReadonlyArray<string>;
  readonly endianness: VScopeEndianness;
  readonly littleEndian: boolean;
  readonly snapshot = Float32Array.from({ length: 1000 * 5 }, (_, index) => index);
  readonly parser = new VScopeFrameParser();
  readonly failRtRead: boolean;
  readonly closeFailureEmitsClose: boolean;
  readonly closeAfterOpenMillis: number | undefined;
  readonly errorAfterOpenMillis: number | undefined;
  readonly frameResponseDelayMillis: number;
  readonly snapshotResponseDelayMillis: number;
  readonly wrongResponseFor: VScopeMessageType | undefined;
  readonly corruptFirstResponsesFor: ReadonlySet<VScopeMessageType>;
  readonly acquisitionStatusReads: number;
  readonly onRequest: ((type: VScopeMessageType) => void) | undefined;
  readonly onResponseReady: ((type: VScopeMessageType) => void) | undefined;
  closeAttempts = 0;
  #closeFailures: number;
  timing = { divider: 1, preTrig: 0 };
  state: VScopeStateValue = VScopeState.Halted;
  requestedState: VScopeStateValue = VScopeState.Halted;
  acquisitionReadsRemaining = 0;
  snapshotValid: boolean;
  controlSignals: { dtr: boolean; rts: boolean } = { dtr: false, rts: false };
  channelMap = [0, 1, 2, 3, 4];
  trigger: { threshold: number; channel: number; mode: VScopeTriggerModeValue } = {
    threshold: 0,
    channel: 0,
    mode: VScopeTriggerMode.Disabled,
  };
  rtValues: number[];
  readonly #requestCounts = new Map<VScopeMessageType, number>();
  readonly requestTypes: Array<VScopeMessageType> = [];

  constructor(options: FakeFirmwareOptions) {
    this.path = options.path;
    this.deviceName = options.deviceName;
    this.variables = options.variables ?? ["a", "b", "c", "d", "e"];
    this.rtLabels = options.rtLabels ?? ["rt0", "rt1"];
    this.endianness = options.endianness ?? Endianness.Little;
    this.littleEndian = this.endianness === Endianness.Little;
    this.rtValues = Array.from({ length: this.rtLabels.length }, () => 0);
    this.failRtRead = options.failRtRead ?? false;
    this.closeFailureEmitsClose = options.closeFailureEmitsClose ?? false;
    this.closeAfterOpenMillis = options.closeAfterOpenMillis;
    this.errorAfterOpenMillis = options.errorAfterOpenMillis;
    this.frameResponseDelayMillis = options.frameResponseDelayMillis ?? 0;
    this.snapshotResponseDelayMillis = options.snapshotResponseDelayMillis ?? 0;
    this.wrongResponseFor = options.wrongResponseFor;
    this.corruptFirstResponsesFor = new Set(options.corruptFirstResponsesFor ?? []);
    this.acquisitionStatusReads = options.acquisitionStatusReads ?? 1;
    this.snapshotValid = options.snapshotValid ?? true;
    this.onRequest = options.onRequest;
    this.onResponseReady = options.onResponseReady;
    this.#closeFailures = options.closeFailures ?? 0;
  }

  nextCloseError(): Error | undefined {
    this.closeAttempts += 1;
    if (this.#closeFailures <= 0) {
      return undefined;
    }

    this.#closeFailures -= 1;
    return new Error("close failed");
  }

  receive(bytes: Uint8Array): ReadonlyArray<FakeFirmwareResponse> {
    return this.parser.push(bytes).map((frame) => ({
      requestType: frame.type,
      ...this.handle(frame.type, frame.payload),
    }));
  }

  responseReady(type: VScopeMessageType): void {
    this.onResponseReady?.(type);
  }

  requestCount(type: VScopeMessageType): number {
    return this.#requestCounts.get(type) ?? 0;
  }

  private handle(type: VScopeMessageType, payload: Uint8Array): FakeFirmwareResponseBody {
    const requestCount = this.requestCount(type) + 1;
    this.#requestCounts.set(type, requestCount);
    this.requestTypes.push(type);
    this.onRequest?.(type);

    if (type === this.wrongResponseFor) {
      return this.response(VScopeMessageType.GetStatus, this.statusPayload());
    }

    switch (type) {
      case VScopeMessageType.GetInfo:
        return this.response(type, this.infoPayload());
      case VScopeMessageType.GetTiming:
        return this.response(type, this.timingPayload());
      case VScopeMessageType.SetTiming: {
        const reader = new ByteReader(payload, this.littleEndian);
        this.timing = { divider: reader.u32(), preTrig: reader.u32() };
        return this.response(type, this.timingPayload());
      }
      case VScopeMessageType.GetStatus:
        this.advanceStatus();
        return this.response(type, this.statusPayload());
      case VScopeMessageType.SetState:
        return this.setRequestedState(
          fakeState(new ByteReader(payload, this.littleEndian).u8()),
          type,
        );
      case VScopeMessageType.GetFrame:
        return this.response(
          type,
          this.floatsPayload(this.snapshot.subarray(0, 5)),
          this.frameResponseDelayMillis,
        );
      case VScopeMessageType.GetSnapshotHeader:
        if (!this.snapshotValid) {
          return this.error(VScopeStatus.NotReady);
        }
        return this.response(type, this.snapshotHeaderPayload());
      case VScopeMessageType.GetSnapshotData:
        return this.snapshotData(payload);
      case VScopeMessageType.GetVarList:
        return this.namePage(type, this.variables, payload);
      case VScopeMessageType.GetChannelMap:
        return this.response(type, Uint8Array.from(this.channelMap));
      case VScopeMessageType.SetChannelMap: {
        const reader = new ByteReader(payload, this.littleEndian);
        const channel = reader.u8();
        const variable = reader.u8();
        this.channelMap[channel] = variable;
        return this.response(type, Uint8Array.of(channel, variable));
      }
      case VScopeMessageType.GetRtLabels:
        return this.namePage(type, this.rtLabels, payload);
      case VScopeMessageType.GetRtBuffer: {
        const reader = new ByteReader(payload, this.littleEndian);
        const index = reader.u8();
        const value = this.rtValues[index];
        return this.failRtRead || value === undefined
          ? this.error(VScopeStatus.Range)
          : this.response(type, this.floatsPayload(Float32Array.of(value)));
      }
      case VScopeMessageType.SetRtBuffer: {
        const reader = new ByteReader(payload, this.littleEndian);
        const index = reader.u8();
        const value = reader.f32();
        if (index >= this.rtValues.length) {
          return this.error(VScopeStatus.Range);
        }
        this.rtValues[index] = value;
        return this.response(type, this.floatsPayload(Float32Array.of(value)));
      }
      case VScopeMessageType.GetTrigger:
        return this.response(type, this.triggerPayload());
      case VScopeMessageType.SetTrigger: {
        const reader = new ByteReader(payload, this.littleEndian);
        this.trigger = {
          threshold: reader.f32(),
          channel: reader.u8(),
          mode: fakeTriggerMode(reader.u8()),
        };
        return this.response(type, this.triggerPayload());
      }
      default:
        return this.error(VScopeStatus.BadParam);
    }
  }

  private setRequestedState(
    requestedState: VScopeStateValue,
    responseType: VScopeMessageType,
  ): FakeFirmwareResponseBody {
    if (requestedState === VScopeState.Running) {
      if (this.state !== VScopeState.Halted && this.state !== VScopeState.Running) {
        return this.error(VScopeStatus.NotReady);
      }
    }

    if (requestedState === VScopeState.Acquiring && this.state !== VScopeState.Running) {
      return this.error(VScopeStatus.NotReady);
    }

    this.requestedState = requestedState;
    this.state = requestedState;
    if (requestedState === VScopeState.Running) {
      this.snapshotValid = false;
    } else if (requestedState === VScopeState.Acquiring) {
      this.snapshotValid = false;
      this.acquisitionReadsRemaining = this.acquisitionStatusReads;
    }
    return this.response(responseType, this.statusPayload());
  }

  private advanceStatus(): void {
    if (this.state === VScopeState.Acquiring) {
      if (this.acquisitionReadsRemaining > 0) {
        this.acquisitionReadsRemaining -= 1;
      }
      if (this.acquisitionReadsRemaining === 0) {
        this.state = VScopeState.Halted;
        this.requestedState = VScopeState.Halted;
        this.snapshotValid = true;
      }
    }
  }

  private statusPayload(): Uint8Array {
    const flags =
      (this.snapshotValid ? VScopeStatusFlag.SnapshotValid : 0) |
      (this.state !== this.requestedState ? VScopeStatusFlag.RequestPending : 0) |
      (this.trigger.mode !== VScopeTriggerMode.Disabled ? VScopeStatusFlag.TriggerEnabled : 0);
    return Uint8Array.of(this.state, this.requestedState, flags);
  }

  private response(
    type: VScopeMessageType,
    payload: Uint8Array,
    delayMillis = 0,
  ): FakeFirmwareResponseBody {
    const shouldCorrupt = this.corruptFirstResponsesFor.has(type) && this.requestCount(type) === 1;
    const bytes = Effect.runSync(encodeVScopeFrame({ type, payload }));
    if (shouldCorrupt) {
      corruptCrc(bytes);
    }

    return {
      bytes,
      delayMillis,
    };
  }

  private error(status: VScopeStatus): FakeFirmwareResponseBody {
    return this.response(VScopeMessageType.Error, Uint8Array.of(status));
  }

  private infoPayload(): Uint8Array {
    return new ByteWriter(26, this.littleEndian)
      .u8(5)
      .u16(1000)
      .u16(20)
      .u8(this.variables.length)
      .u8(this.rtLabels.length)
      .u8(16)
      .u8(16)
      .u8(this.endianness)
      .fixedString(this.deviceName, 16)
      .toUint8Array();
  }

  private timingPayload(): Uint8Array {
    return new ByteWriter(8, this.littleEndian)
      .u32(this.timing.divider)
      .u32(this.timing.preTrig)
      .toUint8Array();
  }

  private triggerPayload(): Uint8Array {
    return new ByteWriter(6, this.littleEndian)
      .f32(this.trigger.threshold)
      .u8(this.trigger.channel)
      .u8(this.trigger.mode)
      .toUint8Array();
  }

  private snapshotHeaderPayload(): Uint8Array {
    const writer = new ByteWriter(5 + 14 + this.rtValues.length * 4, this.littleEndian)
      .bytes(Uint8Array.from(this.channelMap))
      .u32(this.timing.divider)
      .u32(this.timing.preTrig)
      .f32(this.trigger.threshold)
      .u8(this.trigger.channel)
      .u8(this.trigger.mode);
    for (const value of this.rtValues) {
      writer.f32(value);
    }
    return writer.toUint8Array();
  }

  private snapshotData(payload: Uint8Array): FakeFirmwareResponseBody {
    const reader = new ByteReader(payload, this.littleEndian);
    const startSample = reader.u16();
    const count = reader.u8();
    const start = startSample * 5;
    const end = start + count * 5;
    return this.response(
      VScopeMessageType.GetSnapshotData,
      this.floatsPayload(this.snapshot.subarray(start, end)),
      this.snapshotResponseDelayMillis,
    );
  }

  private namePage(
    type: VScopeMessageType,
    names: ReadonlyArray<string>,
    request: Uint8Array,
  ): FakeFirmwareResponseBody {
    const reader = new ByteReader(request, this.littleEndian);
    const start = reader.u8();
    const requested = reader.u8();
    const maxEntries = Math.floor((252 - 3) / 16);
    const count = Math.min(requested, Math.max(0, names.length - start), maxEntries);
    const writer = new ByteWriter(3 + count * 16, this.littleEndian)
      .u8(names.length)
      .u8(start)
      .u8(count);

    for (let index = 0; index < count; index += 1) {
      const name = names[start + index];
      if (name === undefined) {
        throw new Error(`Missing fake firmware name at index ${start + index}`);
      }
      writer.fixedString(name, 16);
    }

    return this.response(type, writer.toUint8Array());
  }

  private floatsPayload(values: Float32Array): Uint8Array {
    const writer = new ByteWriter(values.length * 4, this.littleEndian);
    for (const value of values) {
      writer.f32(value);
    }
    return writer.toUint8Array();
  }
}

function corruptCrc(bytes: Uint8Array): void {
  const crcIndex = bytes.byteLength - 1;
  const crc = bytes[crcIndex];
  if (crc === undefined) {
    throw new Error("Cannot corrupt CRC of an empty frame.");
  }
  bytes[crcIndex] = crc ^ 0xff;
}

function fakeState(value: number): VScopeStateValue {
  switch (value) {
    case VScopeState.Halted:
    case VScopeState.Running:
    case VScopeState.Acquiring:
    case VScopeState.Misconfigured:
      return value;
    default:
      throw new Error(`Unknown fake firmware state ${value}`);
  }
}

function fakeTriggerMode(value: number): VScopeTriggerModeValue {
  switch (value) {
    case VScopeTriggerMode.Disabled:
    case VScopeTriggerMode.Rising:
    case VScopeTriggerMode.Falling:
    case VScopeTriggerMode.Both:
      return value;
    default:
      throw new Error(`Unknown fake firmware trigger mode ${value}`);
  }
}
