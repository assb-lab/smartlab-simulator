import { axes, type Axis, type Pose } from "./geometry.ts";

const motorAxes = Object.keys(axes) as Axis[];

export function interpolatePose(from: Pose, to: Pose, fraction: number): Pose {
  if (fraction <= 0) return from;
  if (fraction >= 1) return to;
  const pose = { ...from };
  for (const axis of motorAxes) pose[axis] += (to[axis] - from[axis]) * fraction;
  return pose;
}

// Display time only. Angular axes and the linear Z drive have different units.
export function travelMilliseconds(from: Pose, to: Pose) {
  let distance = 0;
  for (const axis of motorAxes)
    distance = Math.max(distance, Math.abs(to[axis] - from[axis]) / (axis === "z" ? 1 : 50));
  return distance === 0 ? 0 : Math.min(1800, 300 + 600 * distance);
}
