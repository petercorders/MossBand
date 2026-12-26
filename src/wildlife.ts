import * as T from "three";
import { creekZ, fishingCreekZ, siteLength, southTrailZ, waysideFlowers } from "./commons";
import { forestFloor, oval } from "./forest";
import { wildlifePose, type WildlifeKind } from "./wildlife-motion";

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
      const active = !!effect;
      if (effect?.kind === "firefly") firefly(0, 0, 0, 0);
      effect = undefined;
      group.visible = false;
      return active;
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
