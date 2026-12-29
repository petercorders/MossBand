import * as T from "three";
import { creekZ, fishingCreekZ, siteLength, southTrailZ, waysideFlowers } from "./commons";
import { forestFloor, oval } from "./forest";
import { wildlifePose, type WildlifeKind } from "./wildlife-motion";
import type { Sighting } from "./forest-finds";

export function wildlifeHabitat(kind: Sighting, site: number, side = 1) {
  const x = site * siteLength + (kind === "butterfly" ? side * waysideFlowers.x : -2.65);
  return kind === "butterfly" ? { x, y: forestFloor + 0.86, z: waysideFlowers.z + 0.28 }
    : { x, y: forestFloor + 1.32, z: southTrailZ(x) + 0.28 };
}

export function buildWildlife(firefly: (x: number, y: number, z: number, opacity: number) => void) {
  const group = new T.Group();
  const wingShape = new T.Shape();
  wingShape.moveTo(0, 0);
  wingShape.quadraticCurveTo(0.025, 0.17, 0.14, 0.12);
  wingShape.quadraticCurveTo(0.24, 0.06, 0.125, -0.025);
  wingShape.quadraticCurveTo(0.10, -0.11, 0, 0);
  const wing = new T.ShapeGeometry(wingShape, 4).rotateX(-Math.PI / 2);
  const wings = new T.MeshBasicMaterial({ color: 0xb98664, side: T.DoubleSide, transparent: true, depthWrite: false });
  const body = new T.MeshBasicMaterial({ color: 0x694e49, transparent: true, depthWrite: false });
  const butterfly = new T.Group();
  const left = new T.Mesh(wing, wings);
  const right = new T.Mesh(wing, wings);
  right.scale.x = -1;
  const thorax = new T.Mesh(oval, body);
  thorax.scale.set(0.025, 0.031, 0.099);
  butterfly.add(left, right, thorax);

  const ring = new T.Mesh(new T.RingGeometry(0.85, 1, 28).rotateX(-Math.PI / 2),
    new T.MeshBasicMaterial({ color: 0xb3c8c2, transparent: true, depthWrite: false }));
  group.add(butterfly, ring);
  group.visible = false;
  let effect: { kind: WildlifeKind; began: number; x: number; z: number } | undefined;
  let perched: Sighting | undefined;

  return {
    group,
    start(kind: WildlifeKind, now: number, site: number, fishing: boolean) {
      const origin = site * siteLength;
      const x = origin + (kind === "butterfly" ? waysideFlowers.x : 2.65);
      const z = kind === "butterfly" ? waysideFlowers.z : kind === "firefly" ? southTrailZ(x) + 0.67
        : fishing ? fishingCreekZ(x, origin) : creekZ(x);
      effect = { kind, began: now, x, z };
      butterfly.visible = kind === "butterfly";
      ring.visible = kind === "ripple";
      group.visible = true;
    },
    stop() {
      const active = !!effect || !!perched;
      if (effect?.kind === "firefly" || perched === "firefly") firefly(0, 0, 0, 0);
      effect = undefined;
      perched = undefined;
      group.visible = false;
      return active;
    },
    perch(kind: Sighting, { x, y, z }: ReturnType<typeof wildlifeHabitat>) {
      this.stop();
      perched = kind;
      group.visible = true;
      ring.visible = false;
      butterfly.visible = kind === "butterfly";
      if (kind === "firefly") firefly(x, y, z, 0.72);
      else {
        butterfly.position.set(x, y, z);
        butterfly.rotation.y = -0.4;
        left.rotation.z = 0.37;
        right.rotation.z = -0.37;
        wings.opacity = body.opacity = 1;
      }
    },
    get active() { return !!effect; },
    update(now: number, leftEdge: number, rightEdge: number) {
      if (!effect) return false;
      const { x, z, began, kind } = effect;
      const elapsed = (now - began) / 1000;
      if (x < leftEdge || x > rightEdge) return this.stop();
      if (kind === "firefly") {
        const pose = wildlifePose(kind, elapsed);
        if (!pose) return this.stop();
        firefly(x + pose.x, forestFloor + 0.62 + pose.y, z + pose.z, pose.opacity);
      } else if (kind === "ripple") {
        const pose = wildlifePose(kind, elapsed);
        if (!pose) return this.stop();
        ring.position.set(x, forestFloor + 0.039, z);
        ring.scale.setScalar(pose.radius);
        ring.material.opacity = pose.opacity;
      } else {
        const pose = wildlifePose(kind, elapsed);
        if (!pose) return this.stop();
        butterfly.position.set(x + pose.x, forestFloor + 0.65 + pose.y, z + pose.z);
        butterfly.rotation.y = pose.x * 0.9 - 0.4;
        left.rotation.z = pose.wing;
        right.rotation.z = -pose.wing;
        wings.opacity = body.opacity = pose.opacity;
      }
      return true;
    },
  };
}
