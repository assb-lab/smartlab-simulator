"""Build the SmartLab thin-film rig in Blender. See models/README.md."""

import argparse
import gzip
import hashlib
import json
import math
import shutil
import struct
import sys
import tempfile
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

SOURCE_SHA256 = "d594e0d2d7a0a21afc44862b7ab46e2ce42cedfb7f0edd56261bb1ab7f89271c"
CENTER = Vector((0.0, -0.120, 1.235))
OPTICAL_RADIUS = 0.300
# Zero-angle stations along the receiving arm, measured from the sample (m).
RECEIVING_SLIT_FACE = 0.125
RECEIVING_PSA = 0.170
RECEIVING_SOLLER = 0.217
RECEIVING_RAIL_START = 0.100
ANGLE = math.radians(20)
OUT_OF_PLANE_UNITS = ("SL_INCIDENT_SOLLER_OPEN", "SL_SOLLER_25")
INPLANE_UNITS = ("SL_INCIDENT_PSC_05", "SL_PSA_05")
OUT_OF_PLANE_COLLECTION = "09 | Out-of-plane exchange units"
INPLANE_COLLECTION = "10 | In-plane exchange units"
RIG = {}
PAINT = {}


def collection(name):
    result = bpy.data.collections.new(name)
    bpy.context.scene.collection.children.link(result)
    return result


def axis(name, parent=None, displacement=(0, 0, 0)):
    obj = bpy.data.objects.new(name, None)
    AXES.objects.link(obj)
    obj.empty_display_type = "PLAIN_AXES"
    obj.empty_display_size = 0.012
    obj.parent = RIG.get(parent)
    obj.location = displacement
    RIG[name] = obj
    return obj


def material(name, linear_rgb, metal, rough):
    mat = bpy.data.materials.new(name)
    mat.diffuse_color = (*linear_rgb, 1)
    shader = mat.node_tree.nodes.get("Principled BSDF")
    shader.inputs["Base Color"].default_value = mat.diffuse_color
    shader.inputs["Metallic"].default_value = metal
    shader.inputs["Roughness"].default_value = rough
    return mat


def piece(name, points, faces, parent, finish, bevel=0, smooth=()):
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(points, [], faces)
    mesh.update()
    for index in smooth:
        mesh.polygons[index].use_smooth = True
    obj = bpy.data.objects.new(name, mesh)
    NEW_PARTS.objects.link(obj)
    obj.parent = RIG[parent]
    mesh.materials.append(PAINT[finish])
    if bevel:
        mod = obj.modifiers.new("Machined edge", "BEVEL")
        mod.width = bevel
        mod.segments = 2
        mod.harden_normals = True
        normal = obj.modifiers.new("Face normals", "WEIGHTED_NORMAL")
        normal.keep_sharp = True
    return obj


def prism(name, profile, low, high, plane, parent, finish, bevel=0):
    """Extrude a CCW silhouette. The planar bases XY, YZ and ZX are right-handed."""

    def point(u, v, w):
        if plane == "XY":
            return (u, v, w)
        if plane == "YZ":
            return (w, u, v)
        return (v, w, u)

    count = len(profile)
    signed_area = sum(
        u * profile[(i + 1) % count][1] - v * profile[(i + 1) % count][0]
        for i, (u, v) in enumerate(profile)
    )
    rim = profile if signed_area > 0 else list(reversed(profile))
    verts = [point(u, v, w) for w in (low, high) for u, v in rim]
    faces = [tuple(reversed(range(count))), tuple(range(count, count * 2))]
    faces += [(i, (i + 1) % count, (i + 1) % count + count, i + count) for i in range(count)]
    return piece(name, verts, faces, parent, finish, bevel)


def block(name, xyz, size, parent, finish, bevel=0.001):
    x, y, z = xyz
    a, b, c = [edge / 2 for edge in size]
    return prism(
        name,
        [(x - a, y - b), (x + a, y - b), (x + a, y + b), (x - a, y + b)],
        z - c,
        z + c,
        "XY",
        parent,
        finish,
        bevel,
    )


def lathe(name, origin, profile, direction, parent, finish, segments=64, smooth=True):
    """Turn a closed (radius, axial coordinate) profile; supports open-centre rings."""
    n = len(profile)
    vertices = []
    faces = []
    smooth_faces = []
    axial = Vector(direction).normalized()
    radial = Vector((1, 0, 0)) if abs(axial.x) < 0.9 else Vector((0, 1, 0))
    tangent = axial.cross(radial)
    for j in range(segments):
        angle = math.tau * j / segments
        out = radial * math.cos(angle) + tangent * math.sin(angle)
        for radius, distance in profile:
            vertices.append(Vector(origin) + radius * out + distance * axial)
    for j in range(segments):
        next_ring = (j + 1) % segments
        for k in range(n):
            next_k = (k + 1) % n
            faces.append((j * n + k, next_ring * n + k, next_ring * n + next_k, j * n + next_k))
            if smooth and profile[k][1] != profile[next_k][1]:
                smooth_faces.append(len(faces) - 1)
    return piece(name, vertices, faces, parent, finish, smooth=smooth_faces)


def drum(name, xyz, radius, depth, parent, finish, direction=(0, 0, 1), hole=0, segments=64):
    # Zero-radius ends are capped once, keeping pole normals and indices well defined.
    if hole:
        half = depth / 2
        return lathe(
            name,
            xyz,
            [(hole, -half), (radius, -half), (radius, half), (hole, half)],
            direction,
            parent,
            finish,
            segments,
        )
    axial = Vector(direction).normalized()
    radial = Vector((1, 0, 0)) if abs(axial.x) < 0.9 else Vector((0, 1, 0))
    tangent = axial.cross(radial)
    vertices = [
        Vector(xyz)
        + s * axial
        + radius
        * (radial * math.cos(math.tau * i / segments) + tangent * math.sin(math.tau * i / segments))
        for s in (-depth / 2, depth / 2)
        for i in range(segments)
    ]
    faces = [tuple(reversed(range(segments))), tuple(range(segments, 2 * segments))]
    faces += [
        (i, (i + 1) % segments, (i + 1) % segments + segments, i + segments) for i in range(segments)
    ]
    return piece(
        name, vertices, faces, parent, finish, smooth=range(2, segments + 2) if segments > 8 else ()
    )


def screw(name, xyz, parent, direction=(0, 0, 1), radius=0.0024):
    """Raised circular socket head and a dark hexagonal recess at its outward face."""
    unit = Vector(direction)
    drum(name + " | head", xyz, radius, 0.0012, parent, "steel", direction, segments=16)
    drum(
        name + " | socket",
        Vector(xyz) + unit * 0.00063,
        radius * 0.47,
        0.00012,
        parent,
        "seal",
        direction,
        segments=6,
    )


def cut_opening(target, cutter, label):
    bpy.context.view_layer.update()
    modifier = target.modifiers.new(label, "BOOLEAN")
    modifier.operation, modifier.solver, modifier.object = "DIFFERENCE", "EXACT", cutter
    bpy.context.view_layer.objects.active = target
    bpy.ops.object.modifier_move_to_index(modifier=modifier.name, index=0)
    bpy.ops.object.modifier_apply(modifier=modifier.name)
    bpy.data.objects.remove(cutter, do_unlink=True)


def chi_arc(name, inner, outer, left, right, a0, a1, parent, finish, bevel=0.0005):
    # At 0 degrees a shoe lies below the sample. At +90 it is behind the sample.
    count = max(3, math.ceil(abs(a1 - a0) / 3))
    angles = [math.radians(a0 + (a1 - a0) * i / count) for i in range(count + 1)]
    verts = [
        (x, r * math.sin(a), -r * math.cos(a))
        for a in angles
        for x, r in ((left, inner), (right, inner), (right, outer), (left, outer))
    ]
    faces = [(0, 1, 2, 3), tuple(reversed(range(4 * count, 4 * count + 4)))]
    for s in range(count):
        for i in range(4):
            j = (i + 1) % 4
            faces.append((s * 4 + j, s * 4 + i, s * 4 + i + 4, s * 4 + j + 4))
    return piece(name, verts, [tuple(reversed(f)) for f in faces], parent, finish, bevel)


def make_z_platform():
    base, lift, motor = "SL_Z_BASE", "SL_Z", "SL_Z_MOTOR"
    axis(motor, base, (0.049, -0.054, -0.089))
    # The front reference shows an enclosed, low lift with an outboard drive.
    # Only the visible casing and the vertical displacement of the table are modeled.
    plate = [
        (-0.091, -0.067),
        (-0.070, -0.077),
        (0.057, -0.077),
        (0.064, -0.066),
        (0.059, 0.043),
        (0.039, 0.056),
        (-0.046, 0.056),
        (-0.087, 0.037),
    ]
    prism("Z base | low support plate", plate, -0.112, -0.103, "XY", base, "silver", 0.0015)
    block(
        "Z base | stationary lower shoe", (0, -0.004, -0.102), (0.084, 0.088, 0.008), base, "gun", 0.002
    )
    block("Z base | contact ledge", (0.043, -0.045, -0.101), (0.037, 0.060, 0.007), base, "alloy", 0.001)
    for x in (-0.061, 0.050):
        screw("Z base | plate fixing", (x, -0.071, -0.1026), base, radius=0.002)
    # Low silver rectangular body and circular shoulder immediately underneath
    # the sample holder. The overlap at the lower seam accommodates +/-2 mm.
    block("Z lift | rectangular body", (0, 0, -0.0835), (0.083, 0.082, 0.029), lift, "silver", 0.003)
    block("Z lift | lower lip", (0, -0.001, -0.098), (0.084, 0.084, 0.004), lift, "alloy", 0.001)
    lathe(
        "Z lift | circular shoulder",
        (0, 0, -0.066),
        [
            (0.037, -0.006),
            (0.050, -0.006),
            (0.056, -0.003),
            (0.056, 0.003),
            (0.052, 0.006),
            (0.039, 0.006),
            (0.037, 0.004),
        ],
        (0, 0, 1),
        lift,
        "silver",
    )
    block(
        "Z base | motor mounting tab",
        (0.048, -0.023, -0.093),
        (0.027, 0.020, 0.020),
        base,
        "silver",
        0.001,
    )
    block("Z motor | low silver case", (0, 0, 0), (0.021, 0.055, 0.022), motor, "silver", 0.002)
    block("Z motor | dark upper strip", (0, -0.003, 0.011), (0.016, 0.040, 0.0007), motor, "gun", 0.0003)
    block("Z motor | front bezel", (0, -0.0278, 0), (0.0215, 0.0020, 0.0222), motor, "alloy", 0.001)
    drum(
        "Z motor | yellow end label",
        (0, -0.029, 0),
        0.0099,
        0.00035,
        motor,
        "yellow",
        (0, -1, 0),
        segments=40,
    )
    block(
        "Z motor | dark band", (-0.0040, -0.02926, 0.0004), (0.0090, 0.00017, 0.0046), motor, "seal", 0
    )
    block("Z motor | red band", (0.0045, -0.02927, 0.0004), (0.0080, 0.00017, 0.0046), motor, "red", 0)


def make_stage():
    lift, chi, phi, ry, rx = "SL_Z", "SL_CHI", "SL_PHI", "SL_RY", "SL_RX"
    drum(
        "Stage adapter | rear register",
        (0, 0.201, 0),
        0.077,
        0.016,
        "SL_GONIO_BASE",
        "silver",
        (0, 1, 0),
    )
    # Offset the cradle along its own rotation axis. From the front, its guide
    # runs to the left of the enclosed lift and leaves the marked Z case visible.
    block(
        "Stage adapter | mounting bridge",
        (-0.045, 0.156, 0.004),
        (0.053, 0.079, 0.045),
        "SL_GONIO_BASE",
        "warm",
        0.004,
    )
    make_z_platform()
    before_cradle = set(NEW_PARTS.objects)
    # A half cradle leaves both ends of the beam path clear. Its two curved races
    # are concentric with the surface, as is the moving saddle between them.
    chi_arc("Chi | half-cradle casting", 0.107, 0.130, -0.029, 0.029, -28, 142, lift, "warm", 0.0016)
    for x in (-0.021, 0.021):
        chi_arc("Chi | guide shoulder", 0.103, 0.108, x - 0.0047, x + 0.0047, -25, 140, lift, "gun")
        chi_arc("Chi | ground race", 0.101, 0.104, x - 0.0032, x + 0.0032, -24, 139, lift, "steel")
    chi_arc("Chi | geared sector", 0.105, 0.109, -0.006, 0.006, -26, 140, lift, "brass")
    for a in range(-20, 141, 10):
        angle = math.radians(a)
        y, z = 0.119 * math.sin(angle), -0.119 * math.cos(angle)
        drum(
            "Chi | scale division",
            (0.0294, y, z),
            0.0016 if a % 30 == 0 else 0.00085,
            0.0008,
            lift,
            "gun",
            (1, 0, 0),
            segments=10,
        )
    for a in (-20, 39, 80, 132):
        angle = math.radians(a)
        screw(
            "Chi | cover screw",
            (-0.0293, 0.118 * math.sin(angle), -0.118 * math.cos(angle)),
            lift,
            (-1, 0, 0),
        )
    chi_arc("Chi carriage | saddle", 0.079, 0.103, -0.035, 0.035, -17, 17, chi, "silver", 0.0015)
    block("Chi carriage | load plate", (0, 0.001, -0.080), (0.077, 0.067, 0.014), chi, "gun", 0.003)
    block("Chi | worm gearbox", (0.044, 0.003, -0.091), (0.029, 0.042, 0.035), chi, "indigo", 0.003)
    drum("Chi | motor", (0.066, 0.003, -0.091), 0.013, 0.024, chi, "gun", (1, 0, 0), segments=32)
    drum("Chi | motor cap", (0.079, 0.003, -0.091), 0.012, 0.003, chi, "seal", (1, 0, 0), segments=32)

    for part in set(NEW_PARTS.objects) - before_cradle:
        part.location.x -= 0.058
    block(
        "Chi carriage | platen bridge",
        (-0.030, 0.009, -0.075),
        (0.067, 0.049, 0.012),
        chi,
        "alloy",
        0.002,
    )
    drum("Phi | bearing housing", (0, 0, -0.073), 0.048, 0.017, chi, "alloy")
    drum("Phi | race seal", (0, 0, -0.064), 0.0465, 0.003, chi, "seal")
    drum("Phi | stationary index collar", (0, 0, -0.063), 0.0485, 0.003, chi, "silver", hole=0.043)
    drum("Phi | rotating flange", (0, 0, -0.059), 0.046, 0.008, phi, "steel")
    drum("Phi | encoder drum", (0, 0, -0.0535), 0.044, 0.003, phi, "gun")
    for i in range(36):
        a = i * math.tau / 36
        r = 0.0468
        depth = 0.0032 if i % 3 == 0 else 0.0018
        # Narrow bars follow the circumference and stay visible from the side.
        obj = block("Phi | engraved index", (0, 0, -0.0593), (0.001, 0.0005, depth), phi, "gun", 0)
        obj.rotation_euler.z = -a
        obj.location = (r * math.sin(a), r * math.cos(a), 0)
    block("Phi | datum", (0, -0.0484, -0.064), (0.004, 0.0016, 0.004), chi, "cyan", 0.0002)

    # Two orthogonal fine-tip carriages sit between the azimuth table and platen.
    block("Ry | fixed bed", (0, 0, -0.047), (0.063, 0.064, 0.011), phi, "silver", 0.003)
    for y in (-0.022, 0.022):
        block("Ry | guide", (0, y, -0.040), (0.056, 0.006, 0.006), phi, "steel")
    axis("SL_RY_MOTOR", phi, (0.051, 0.015, -0.048))
    block(
        "Ry | differential screw motor",
        (0, 0, 0),
        (0.054, 0.024, 0.023),
        "SL_RY_MOTOR",
        "gun",
        0.0025,
    )
    block("Ry | connector cap", (0.028, 0, 0), (0.006, 0.021, 0.020), "SL_RY_MOTOR", "seal")
    block("Ry | tilting saddle", (0, 0, -0.037), (0.057, 0.058, 0.010), ry, "alloy", 0.003)
    for x in (-0.019, 0.019):
        block("Rx | guide", (x, 0, -0.030), (0.006, 0.052, 0.006), ry, "steel")
    axis("SL_RX_MOTOR", ry, (-0.012, 0.045, -0.035))
    block(
        "Rx | differential screw motor",
        (0, 0, 0),
        (0.024, 0.048, 0.022),
        "SL_RX_MOTOR",
        "gun",
        0.0025,
    )
    block("Rx | connector cap", (0, 0.025, 0), (0.021, 0.006, 0.018), "SL_RX_MOTOR", "seal")
    block("Rx | tilting saddle", (0, 0, -0.026), (0.052, 0.055, 0.010), rx, "alloy", 0.002)
    drum("RxRy | upper platen", (0, 0, -0.018), 0.034, 0.009, rx, "silver", hole=0.010)
    drum("Wafer plate | removable spacer", (0, 0, -0.011), 0.031, 0.006, rx, "gun")
    drum("Wafer plate | turned rim", (0, 0, -0.0074), 0.038, 0.0032, rx, "steel")
    drum("Wafer plate | face", (0, 0, -0.0042), 0.038, 0.0032, rx, "alloy")
    drum("Wafer plate | recessed chuck", (0, 0, -0.0023), 0.028, 0.0008, rx, "gun")
    for a in (35, 145, 225, 315):
        t = math.radians(a)
        screw(
            "Wafer plate | countersunk screw",
            (0.033 * math.cos(t), 0.033 * math.sin(t), -0.00265),
            rx,
            radius=0.00165,
        )
    for side in (-1, 1):
        block(
            "Wafer plate | leaf retainer",
            (side * 0.017, 0.006, -0.0018),
            (0.012, 0.004, 0.0012),
            rx,
            "brass",
            0.0003,
        )
        screw("Wafer plate | leaf fixing", (side * 0.020, 0.006, -0.0013), rx, radius=0.0016)
    block(
        "Coupon | substrate", (0, 0, -0.000975), (0.026, 0.020, 0.00185), "SL_SAMPLE", "silicon", 0.00018
    )
    # The visible film ends exactly at the common pivot, z=0. Its display
    # thickness is schematic and does not enter the diffraction calculation.
    block(
        "Coupon | thin-film face",
        (0, 0, -0.000025),
        (0.0259, 0.0199, 0.00005),
        "SL_SAMPLE",
        "film",
        0.000015,
    )


def make_inplane():
    carrier, azimuth = "SL_THETA_D", "SL_TWO_THETA_CHI"

    def sector(name, inner, outer, start, stop, front, rear, finish):
        steps = math.ceil((stop - start) / 3)
        angles = [math.radians(start + (stop - start) * i / steps) for i in range(steps + 1)]
        profile = [
            (r * math.sin(t), r * math.cos(t))
            for r, sweep in ((outer, angles), (inner, reversed(angles)))
            for t in sweep
        ]
        return prism(name, profile, front, rear, "ZX", carrier, finish, 0.002)

    # The conventional straight outer rail belongs to the powder arrangement.
    # The thin-film configuration ends the rear arm at a compact sector casting.
    sector("Theta-d | sector casting", 0.132, 0.309, -46, 51, 0.208, 0.287, "indigo")
    for lower, upper in ((-45, -16), (-15.5, 17), (17.5, 50)):
        sector("Theta-d | front access cover", 0.160, 0.305, lower, upper, 0.203, 0.211, "indigo")
        for radius, angle in ((0.178, lower + 6), (0.282, upper - 6)):
            t = math.radians(angle)
            screw(
                "Theta-d | recessed sector bolt",
                (radius * math.cos(t), 0.202, radius * math.sin(t)),
                carrier,
                (0, -1, 0),
                0.0035,
            )
    sector("Theta-d | machined register", 0.137, 0.145, -44, 49, 0.204, 0.210, "silver")
    # A deep yoke reaches forward from the theta_d arm behind the sample.
    # The lower bearing is carried by theta_d; the radial bridge above it
    # carries *all* of RS1, RS2, their mounting bed, rail and detector.
    block("Theta-d | heel", (0.096, 0.226, -0.026), (0.143, 0.056, 0.075), carrier, "indigo", 0.009)
    beam = [
        (0.237, 0.001),
        (0.237, -0.085),
        (0.186, -0.163),
        (0.140, -0.244),
        (0.044, -0.255),
        (-0.016, -0.246),
        (-0.028, -0.219),
        (0.020, -0.205),
        (0.114, -0.193),
        (0.146, -0.119),
        (0.181, -0.071),
        (0.181, -0.004),
    ]
    prism("Theta-d | in-plane bearing yoke", beam, 0.018, 0.077, "YZ", carrier, "indigo", 0.006)
    inset = [
        (0.211, -0.050),
        (0.211, -0.078),
        (0.164, -0.148),
        (0.128, -0.219),
        (0.063, -0.229),
        (0.057, -0.215),
        (0.117, -0.205),
        (0.150, -0.138),
        (0.189, -0.078),
    ]
    prism("Theta-d | yoke web", inset, 0.076, 0.080, "YZ", carrier, "alloy", 0.002)
    for y, z in ((0.196, -0.073), (0.155, -0.139), (0.116, -0.211), (0.067, -0.221)):
        screw("Theta-d | yoke bolt", (0.0806, y, z), carrier, (1, 0, 0), 0.004)
    drum("In-plane | gearbox", (0, 0, -0.239), 0.069, 0.060, carrier, "indigo")
    drum("In-plane | lower end cap", (0, 0, -0.270), 0.063, 0.005, carrier, "gun")
    drum("In-plane | bearing register", (0, 0, -0.205), 0.063, 0.010, carrier, "silver")
    drum("In-plane | encoder seal", (0, 0, -0.198), 0.063, 0.004, carrier, "seal")
    drum("2theta-chi | rotary table", (0, 0, -0.190), 0.066, 0.013, azimuth, "indigo")
    drum("2theta-chi | mounting ring", (0, 0, -0.183), 0.057, 0.003, azimuth, "steel", hole=0.035)
    # Silhouette drawn as x-z; the helper's right-handed plane takes (z,x).
    side = [
        (-0.045, -0.186),
        (-0.038, -0.162),
        (0.009, -0.148),
        (0.094, -0.145),
        (0.159, -0.110),
        (0.226, -0.104),
        (0.441, -0.104),
        (0.477, -0.112),
        (0.477, -0.128),
        (0.161, -0.142),
        (0.090, -0.173),
        (0.023, -0.188),
    ]
    prism(
        "2theta-chi | radial receiver arm",
        [(z, x) for x, z in side],
        -0.039,
        0.040,
        "ZX",
        azimuth,
        "indigo",
        0.004,
    )
    inset = [
        (0.107, -0.148),
        (0.166, -0.120),
        (0.443, -0.117),
        (0.457, -0.122),
        (0.164, -0.132),
        (0.107, -0.160),
    ]
    prism(
        "2theta-chi | arm reinforcing rib",
        [(z, x) for x, z in inset],
        -0.043,
        -0.038,
        "ZX",
        azimuth,
        "alloy",
        0.0015,
    )
    for x, z in ((0.145, -0.137), (0.265, -0.123), (0.421, -0.121)):
        screw("2theta-chi | rib bolt", (x, -0.0436, z), azimuth, (0, -1, 0), 0.0036)
    for x, front, z in ((RECEIVING_PSA, 0.037, -0.091), (0.325, 0.020, -0.083), (0.430, 0.020, -0.083)):
        rear = 0.076
        block(
            "2theta-chi | optics bed support",
            (x, (front + rear) / 2, z),
            (0.031, rear - front, 0.091),
            azimuth,
            "gun",
            0.003,
        )
    for a in (70, 140, 210, 277):
        t = math.radians(a)
        screw(
            "2theta-chi | table fixing",
            (0.049 * math.cos(t), 0.049 * math.sin(t), -0.1808),
            azimuth,
            radius=0.0028,
        )
    block(
        "In-plane | azimuth readhead",
        (-0.015, -0.069, -0.208),
        (0.034, 0.015, 0.026),
        carrier,
        "gun",
        0.002,
    )
    block(
        "In-plane | index mark", (-0.014, -0.064, -0.190), (0.003, 0.002, 0.009), azimuth, "cyan", 0.0004
    )


def beam_housing(name, x0, x1, outer, clear, group, finish, bevel, smooth_bore=False):
    """Extrude paired outer and inner YZ perimeters around a clear X-directed bore."""
    n = len(outer)
    profile = outer + clear
    points = [(x, y, z) for x in (x0, x1) for y, z in profile]
    faces = []
    for i in range(n):
        j = (i + 1) % n
        faces.extend(
            [
                (i, i + n, j + n, j),
                (i + 2 * n, j + 2 * n, j + 3 * n, i + 3 * n),
                (i, j, j + 2 * n, i + 2 * n),
                (i + n, i + 3 * n, j + 3 * n, j + n),
            ]
        )
    return piece(name, points, faces, group, finish, bevel, range(3, 4 * n, 4) if smooth_bore else ())


def aperture(name, x0, x1, outer, clear, group, finish, bevel=0.0006):
    def rim(bounds):
        a, b, c, d = bounds
        return [(a, c), (b, c), (b, d), (a, d)]

    return beam_housing(name, x0, x1, rim(outer), rim(clear), group, finish, bevel)


def side_print(name, caption, xyz, size, group, finish, mesh_letters=False, top=False):
    font = bpy.data.curves.new(name, "FONT")
    font.body = caption
    font.size = size
    font.align_x, font.align_y = "CENTER", "CENTER"
    font.resolution_u = 3
    font.materials.append(PAINT[finish])
    obj = bpy.data.objects.new(name, font)
    NEW_PARTS.objects.link(obj)
    if mesh_letters:
        font.space_line = 0.82
        font.extrude = 0.000025
        graph = bpy.context.evaluated_depsgraph_get()
        mesh = bpy.data.meshes.new_from_object(obj.evaluated_get(graph), depsgraph=graph)
        bpy.data.objects.remove(obj, do_unlink=True)
        bpy.data.curves.remove(font)
        obj = bpy.data.objects.new(name, mesh)
        NEW_PARTS.objects.link(obj)
        obj["Inscription"] = " ".join(caption.split())
    obj.parent = RIG[group]
    obj.location = xyz
    if not top:
        obj.rotation_euler.x = math.pi / 2
    return obj


def signal_harness(name, points, group, finish="wire", radius=0.003):
    cable = bpy.data.curves.new(name, "CURVE")
    cable.dimensions = "3D"
    cable.resolution_u = 9
    cable.bevel_depth = radius
    cable.bevel_resolution = 2
    path = cable.splines.new("BEZIER")
    path.bezier_points.add(len(points) - 1)
    for control, p in zip(path.bezier_points, points):
        control.co = p
        control.handle_left_type = control.handle_right_type = "AUTO"
    obj = bpy.data.objects.new(name, cable)
    NEW_PARTS.objects.link(obj)
    obj.parent = RIG[group]
    cable.materials.append(PAINT[finish])


def optical_rail(name, start, end, group, height=-0.051):
    length = end - start
    center = (start + end) / 2
    block(name + " | track", (center, 0, height), (length, 0.093, 0.009), group, "silver", 0.001)
    for y in (-0.031, 0.031):
        # Raised shoulders accept the matching feet of the removable modules.
        block(
            name + " | guide lip",
            (center, y, height + 0.0065),
            (length - 0.005, 0.006, 0.006),
            group,
            "steel",
            0.0006,
        )
    for i in range(4):
        x = start + 0.011 + i * (length - 0.022) / 3
        for y in (-0.041, 0.041):
            screw(name + " | rail fixing", (x, y, height + 0.0045), group, radius=0.0018)


def optical_connector_box(name, group, x, z, upper_sockets):
    block(name + " | patch enclosure", (x, -0.019, z), (0.091, 0.056, 0.033), group, "indigo", 0.0025)
    block(name + " | panel", (x, -0.0476, z), (0.085, 0.0025, 0.025), group, "silver", 0.0008)
    for i, end in enumerate(upper_sockets):
        px = x - 0.021 + i * 0.022
        drum(
            name + " | socket nut", (px, -0.050, z), 0.007, 0.003, group, "steel", (0, -1, 0), segments=6
        )
        drum(
            name + " | connector boot",
            (px, -0.057, z),
            0.0052,
            0.012,
            group,
            "seal",
            (0, -1, 0),
            segments=24,
        )
        sx, sy, sz = end
        drum(
            name + " | module jack", (sx, sy, sz), 0.0056, 0.006, group, "brass", (0, -1, 0), segments=6
        )
        drum(
            name + " | module plug",
            (sx, sy - 0.005, sz),
            0.0048,
            0.009,
            group,
            "seal",
            (0, -1, 0),
            segments=24,
        )
        signal_harness(
            name + " | plug lead",
            [
                (px, -0.063, z),
                (px, -0.073, z - 0.010),
                ((px + sx) / 2, -0.080 - i * 0.008, min(z, sz) - 0.027 - i * 0.005),
                (sx, sy - 0.021, sz - 0.018),
                (sx, sy - 0.010, sz),
            ],
            group,
        )
    # Unoccupied auxiliary circular connector, with a visible patterned insert.
    px = x + 0.027
    drum(name + " | spare port", (px, -0.051, z), 0.0065, 0.004, group, "gun", (0, -1, 0))
    for i in range(5):
        a = i * math.tau / 5
        drum(
            name + " | contact",
            (px + 0.003 * math.cos(a), -0.0532, z + 0.003 * math.sin(a)),
            0.00065,
            0.0004,
            group,
            "brass",
            (0, -1, 0),
            segments=10,
        )


def blue_diamond(name, x, y, z, radius, group):
    prism(
        name,
        [(z + radius, x), (z, x + radius), (z - radius, x), (z, x - radius)],
        y - 0.000045,
        y + 0.000025,
        "ZX",
        group,
        "blue_ink",
    )


def counterbored_fastener(plate, name, center, normal, group, radius=0.0033):
    """Drill the cover and seat its screw underneath a chamfered rim."""
    p, out = Vector(center), Vector(normal)
    cutter = drum("Temporary counterbore", p, radius, 0.010, group, "gun", out, segments=32)
    cut_opening(plate, cutter, "Counterbore")
    lathe(
        name + " | counterbore chamfer",
        p,
        [(radius * 0.66, -0.0018), (radius, -0.0018), (radius, -0.00001), (radius * 0.66, -0.0011)],
        out,
        group,
        "silver",
        32,
    )
    screw(name + " | recessed fastener", p - out * 0.0017, group, out, radius * 0.62)


def incident_short_unit(group, collimator):
    prefix = "PSC short" if collimator else "Soller open short"
    # Both accessories fit beside the Ge crystal. The open version presents a
    # recessed top tray; the PSC has an enclosed lid and a stack of vertical foils.
    opening = (-0.00635, 0.00635, -0.009, 0.009) if collimator else (-0.014, 0.014, -0.0044, 0.0044)
    ceiling = 0.025 if collimator else 0.011
    aperture(
        prefix + " | short machined body",
        -0.0134,
        0.0134,
        (-0.0415, 0.040, -0.010, ceiling),
        opening,
        group,
        "alloy",
        0.0004,
    )
    face = block(
        prefix + " | front cover", (0, -0.0427, 0.009), (0.0268, 0.0026, 0.038), group, "silver", 0.00035
    )
    for x in (-0.0122, 0.0122):
        block(
            prefix + " | upper edge ledge",
            (x, -0.0004, 0.0258 if collimator else 0.0190),
            (0.0023, 0.082, 0.0022 if collimator else 0.0165),
            group,
            "silver",
            0.00025,
        )
    if collimator:
        block(
            "PSC short | removable top lid",
            (0, 0, 0.02565),
            (0.0217, 0.078, 0.0014),
            group,
            "silver",
            0.00022,
        )
        for z in (-0.0059, 0.0222):
            counterbored_fastener(face, prefix, (0, -0.044, z), (0, -1, 0), group, 0.00245)
        for i in range(56):
            block(
                "PSC short | collimating foil",
                (0, (i - 27.5) * 0.000225, 0),
                (0.024, 0.000040, 0.0184),
                group,
                "steel",
                0,
            )
        for x in (-0.01345, 0.01345):
            for z in (-0.006, 0.021):
                screw(
                    "PSC short | side plate screw",
                    (x, 0.032, z),
                    group,
                    (1 if x > 0 else -1, 0, 0),
                    0.00125,
                )
        legend, z, mark = "In-plane\nPSC\n0.5deg", 0.0080, 0.0169
    else:
        block(
            "Soller open short | back of top pocket",
            (0, 0.0398, 0.0187),
            (0.0264, 0.0022, 0.0163),
            group,
            "silver",
            0.00035,
        )
        block(
            "Soller open short | recessed upper floor",
            (0, -0.0004, 0.0113),
            (0.0222, 0.076, 0.0008),
            group,
            "alloy",
            0.0003,
        )
        legend, z, mark = "Soller\nslit\nopen", 0.0086, 0.0191
    blue_diamond(prefix + " | blue orientation diamond", 0, -0.04407, mark, 0.00195, group)
    side_print(
        prefix + " | model engraving",
        legend,
        (0, -0.04407, z),
        0.00535,
        group,
        "blue_ink",
        mesh_letters=True,
    )


def make_incident_optics():
    group = "SL_INCIDENT_OPTICS"
    axis(group, "SL_OMEGA")
    optical_rail("Incident | exchange rail", -0.280, -0.098, group)
    # Photo of the installed configuration: CBO, a top-loading Ge(220)x2
    # module, a short open Soller and the length-limiting slit with its blue tab.
    clear = (-0.015, 0.015, -0.004, 0.004)
    block(
        "CBO | indigo lower casing",
        (-0.2325, -0.002, -0.028),
        (0.079, 0.103, 0.037),
        group,
        "indigo",
        0.0025,
    )
    aperture(
        "CBO | exchange body",
        -0.272,
        -0.193,
        (-0.054, 0.049, -0.010, 0.036),
        clear,
        group,
        "silver",
        0.0015,
    )
    block("CBO | seated lid", (-0.233, -0.002, 0.0375), (0.074, 0.096, 0.003), group, "alloy", 0.0008)
    for x in (-0.263, -0.203):
        for y in (-0.042, 0.038):
            screw("CBO | lid fixing", (x, y, 0.0393), group, radius=0.0021)
    side_print("CBO | device legend", "CBO", (-0.245, -0.0541, 0.013), 0.010, group, "seal")
    block(
        "CBO | blue selector tab",
        (-0.206, -0.054, 0.007),
        (0.008, 0.034, 0.038),
        group,
        "indigo",
        0.0009,
    )
    for z in (-0.004, 0.019):
        screw("CBO | tab fixing", (-0.206, -0.071, z), group, (0, -1, 0), 0.0017)

    block(
        "Ge module | lower carrier", (-0.164, 0, -0.027), (0.058, 0.089, 0.038), group, "indigo", 0.0016
    )
    aperture(
        "Ge module | upright cartridge",
        -0.192,
        -0.164,
        (-0.048, 0.045, -0.010, 0.036),
        clear,
        group,
        "silver",
    )
    slot = "SL_INCIDENT_SLOT"
    axis(slot, group, (-0.1485, 0, 0))
    for unit in (OUT_OF_PLANE_UNITS[0], INPLANE_UNITS[0]):
        axis(unit, slot)
    incident_short_unit(OUT_OF_PLANE_UNITS[0], False)
    incident_short_unit(INPLANE_UNITS[0], True)
    block("Ge module | lower seat", (-0.161, -0.040, -0.011), (0.061, 0.015, 0.005), group, "steel")
    for x in (-0.1905, -0.165):
        for y in (-0.045, 0.042):
            block(
                "Ge module | vertical slide shoulder",
                (x, y, 0.010),
                (0.003, 0.007, 0.042),
                group,
                "silver",
                0.0005,
            )
    side_print(
        "Ge module | cartridge legend",
        "Ge(220)×2",
        (-0.1767, -0.04810, 0.013),
        0.00445,
        group,
        "blue_ink",
        mesh_letters=True,
    )
    blue_diamond("Ge module | blue diamond", -0.188, -0.04808, 0.013, 0.00155, group)
    screw("Ge module | captive lock", (-0.178, -0.049, 0.030), group, (0, -1, 0), 0.0024)
    drum("Ge module | top locator", (-0.174, 0.023, 0.0362), 0.0053, 0.0005, group, "gun")

    aperture(
        "Incident slit | ivory housing",
        -0.133,
        -0.107,
        (-0.051, 0.048, -0.039, 0.034),
        (-0.019, 0.019, -0.010, 0.010),
        group,
        "warm",
        0.0015,
    )
    aperture(
        "Incident slit | outlet lip",
        -0.108,
        -0.106,
        (-0.022, 0.022, -0.013, 0.013),
        (-0.017, 0.017, -0.007, 0.007),
        group,
        "brass",
        0.0004,
    )
    aperture(
        "Incident slit | slit blades",
        -0.112,
        -0.108,
        (-0.019, 0.019, -0.010, 0.010),
        (-0.012, 0.012, -0.0015, 0.0015),
        group,
        "gun",
        0.00015,
    )
    block(
        "Incident slit | lower apron",
        (-0.120, -0.039, -0.028),
        (0.029, 0.030, 0.032),
        group,
        "warm",
        0.0016,
    )
    block(
        "Incident slit | selector tab",
        (-0.118, -0.051, 0.008),
        (0.009, 0.033, 0.034),
        group,
        "indigo",
        0.0007,
    )
    side_print("Incident slit | selector 10", "10", (-0.118, -0.06765, 0.005), 0.0056, group, "silver")
    prism(
        "Incident slit | downward selector index",
        [(0.016, -0.1212), (0.016, -0.1148), (0.012, -0.118)],
        -0.0677,
        -0.06753,
        "ZX",
        group,
        "silver",
    )
    for y in (-0.041, 0.038):
        screw("Incident slit | lid retainer", (-0.121, y, 0.0343), group, radius=0.0018)
    optical_connector_box(
        "IPS", group, -0.238, -0.076, [(-0.179, -0.044, -0.028), (-0.123, -0.051, -0.026)]
    )

    # The inherited simplified shutter hood was solid along its exit path.
    # Machine a bore in the original hood while keeping its external casting.
    hood = bpy.data.objects["Shutter | enamel hood"]
    cutter = block("Temporary shutter bore", (-0.296, 0, 0), (0.059, 0.027, 0.010), group, "gun", 0)
    bpy.context.view_layer.update()
    op = hood.modifiers.new("Beam outlet", "BOOLEAN")
    op.operation = "DIFFERENCE"
    op.solver = "EXACT"
    op.object = cutter
    bpy.context.view_layer.objects.active = hood
    bpy.ops.object.modifier_move_to_index(modifier=op.name, index=0)
    bpy.ops.object.modifier_apply(modifier=op.name)
    bpy.data.objects.remove(cutter, do_unlink=True)


def red_alignment_cross(name, x, y, z, radius, group, angle=0):
    # Both photographed housings carry a small red cross next to the type.
    narrow = radius * 0.40
    outline = [
        (-narrow, radius),
        (narrow, radius),
        (narrow, narrow),
        (radius, narrow),
        (radius, -narrow),
        (narrow, -narrow),
        (narrow, -radius),
        (-narrow, -radius),
        (-narrow, -narrow),
        (-radius, -narrow),
        (-radius, narrow),
        (-narrow, narrow),
    ]
    c, s = math.cos(angle), math.sin(angle)
    profile = [(z + u * s + v * c, x + u * c - v * s) for u, v in outline]
    return prism(name, profile, y - 0.00005, y + 0.00004, "ZX", group, "ink")


def receiver_psa(group):
    # The open PSA in the accessory photograph is a square billet with a bored
    # cylinder. The corners are included exactly, independent of circle resolution.
    corners = [(-0.026, -0.021), (0.026, -0.021), (0.026, 0.021), (-0.026, 0.021)]
    outer, bore = [], []
    for i, (y0, z0) in enumerate(corners):
        y1, z1 = corners[(i + 1) % 4]
        for j in range(16):
            y, z = y0 + (y1 - y0) * j / 16, z0 + (z1 - z0) * j / 16
            outer.append((y, z))
            scale = 0.0142 / math.hypot(y, z)
            bore.append((scale * y, scale * z))
    beam_housing(
        "PSA | square housing and circular bore",
        -0.0215,
        0.0215,
        outer,
        bore,
        group,
        "silver",
        0.00045,
        smooth_bore=True,
    )
    for sign in (-1, 1):
        lathe(
            "PSA | turned mouth",
            (sign * 0.0215, 0, 0),
            [
                (0.0142, -0.0007),
                (0.0149, -0.0007),
                (0.0149, 0.00010),
                (0.01465, 0.00010),
                (0.0142, -0.00035),
            ],
            (sign, 0, 0),
            group,
            "steel",
        )
    prism(
        "PSA | projecting registration ledge",
        [(-0.033, -0.023), (0.023, -0.023), (0.024, -0.0205), (-0.026, -0.0205)],
        -0.0202,
        0.0202,
        "YZ",
        group,
        "silver",
        0.0003,
    )
    drum("PSA | registration dimple", (0, -0.030, -0.02183), 0.00085, 0.00012, group, "gun", segments=20)
    side_print(
        "PSA | PSA open",
        "PSA open",
        (0.0025, -0.02607, -0.0037),
        0.0065,
        group,
        "ink",
        mesh_letters=True,
    )
    red_alignment_cross("PSA | red alignment cross", -0.0128, -0.02607, -0.0037, 0.0018, group)


def receiver_half_degree_psa(group):
    # The two red legends belong to adjacent faces of the same cassette. In its
    # neutral orientation the slit plates are horizontal; all parts turn about X together.
    port = (-0.0125, 0.0125, -0.0071, 0.0071)
    outer = (-0.0178, 0.0208, -0.0205, 0.0180)
    aperture("PSA 0.5 | collimator body", -0.0203, 0.0203, outer, port, group, "alloy", 0.00055)
    for x0, x1 in ((-0.0214, -0.0203), (0.0203, 0.0214)):
        aperture("PSA 0.5 | side plate and clear window", x0, x1, outer, port, group, "silver", 0.0002)
    for i in range(42):
        block(
            "PSA 0.5 | parallel foil",
            (0, 0, (i - 20.5) * 0.000335),
            (0.039, 0.0253, 0.000054),
            group,
            "steel",
            0,
        )
    # The front plate has side runners, a separate name bar and the recessed
    # numbered indicator visible in the accessory photo.
    for x in (-0.0195, 0.0195):
        block(
            "PSA 0.5 | front edge rail",
            (x, -0.01955, -0.00025),
            (0.0032, 0.0030, 0.0405),
            group,
            "silver",
            0.00024,
        )
    block(
        "PSA 0.5 | designation bar",
        (0, -0.01955, 0.01204),
        (0.0352, 0.0030, 0.0082),
        group,
        "silver",
        0.0002,
    )
    side_print(
        "PSA 0.5 | PSA 0.5deg",
        "PSA 0.5deg",
        (0.00225, -0.02112, 0.01205),
        0.0049,
        group,
        "ink",
        mesh_letters=True,
    )
    red_alignment_cross("PSA 0.5 | front cross", -0.0125, -0.02112, 0.01205, 0.00165, group)
    # The gauge is a recess through the small front cover, clear of the X-ray path.
    plate = block(
        "PSA 0.5 | gauge plate", (0, -0.01955, -0.006), (0.0352, 0.0030, 0.0256), group, "silver", 0.0003
    )
    window = block(
        "Temporary gauge aperture", (0, -0.0194, 0.0002), (0.019, 0.008, 0.008), group, "gun", 0.0005
    )
    cut_opening(plate, window, "Gauge opening")
    block(
        "PSA 0.5 | recessed gauge", (0, -0.01798, 0.0002), (0.020, 0.0006, 0.0088), group, "seal", 0.0003
    )
    side_print("PSA 0.5 | scale figure", "5", (-0.006, -0.01837, -0.0015), 0.0031, group, "silver")
    block(
        "PSA 0.5 | gauge tab",
        (0.0040, -0.0188, 0.0022),
        (0.0065, 0.0012, 0.0034),
        group,
        "silver",
        0.0002,
    )
    # Four real counterbores and the scallop in the top cover become front-facing
    # after a positive quarter turn. The top text reads with +X right and +Y up.
    outline = [(-0.0214, 0.0208), (0.0214, 0.0208), (0.0214, -0.0208), (0.007, -0.0208)]
    for i in range(17):
        a = math.pi * i / 16
        outline.append((0.0067 * math.cos(a), -0.0208 + 0.0048 * math.sin(a)))
    outline.append((-0.0214, -0.0208))
    lid = prism(
        "PSA 0.5 | scalloped top cover", outline, 0.01805, 0.0209, "XY", group, "silver", 0.00024
    )
    for x, y in ((-0.0127, 0.0153), (0.0127, 0.0153), (-0.0108, -0.0159), (0.0108, -0.0159)):
        counterbored_fastener(lid, "PSA 0.5 lid", (x, y, 0.0209), (0, 0, 1), group)
    side_print(
        "PSA 0.5 | In-plane PSA 0.5deg",
        "In-plane\nPSA\n0.5deg",
        (0, -0.0026, 0.02097),
        0.0057,
        group,
        "ink",
        mesh_letters=True,
        top=True,
    )
    cross = red_alignment_cross("PSA 0.5 | top cross", 0, -0.02097, 0.0078, 0.0019, group, math.pi / 4)
    cross.rotation_euler.x = -math.pi / 2


def receiver_soller(group):
    outer, opening = (-0.0235, 0.0255, -0.020, 0.019), (-0.0086, 0.0086, -0.0125, 0.0125)
    aperture("Soller | machined body", -0.0203, 0.0203, outer, opening, group, "alloy")
    for x0, x1 in ((-0.0215, -0.0203), (0.0203, 0.0215)):
        aperture("Soller | rectangular end plate", x0, x1, outer, opening, group, "silver", 0.00025)
    # At theta_d=0 the scan direction is vertical. Lamellae run along lab XZ
    # and limit axial divergence in Y. An even number leaves the central channel open.
    for i in range(10):
        block(
            "Soller | axial collimator foil",
            (0, (i - 4.5) * 0.00170, 0),
            (0.039, 0.00016, 0.0253),
            group,
            "steel",
            0,
        )
    for x in (-0.0195, 0.0195):
        block(
            "Soller | lid edge runner",
            (x, 0, 0.01995),
            (0.0036, 0.0506, 0.0021),
            group,
            "silver",
            0.00025,
        )
    # The photograph shows a recessed cover between two runners with a relieved rear edge.
    top = [(-0.0173, -0.0246), (0.0173, -0.0246), (0.0173, 0.0252), (-0.0035, 0.0252)]
    for i in range(13):
        a = i * math.pi / 12
        top.append((-0.007 + 0.0035 * math.cos(a), 0.0234 - 0.0035 * math.sin(a)))
    top += [(-0.0105, 0.0252), (-0.0173, 0.0252)]
    prism("Soller | removable top panel", top, 0.0187, 0.02095, "XY", group, "silver", 0.0002)

    # Cut the four counterbores through the operator-facing end cover. Its
    # arched notch at the bottom exposes the pilot hole in the locating ledge.
    edge = [(-0.0214, 0.021), (0.0214, 0.021), (0.0214, -0.0215), (0.0065, -0.0215)]
    for i in range(15):
        a = i * math.pi / 14
        edge.append((0.0060 * math.cos(a), -0.0215 + 0.0047 * math.sin(a)))
    edge.append((-0.0214, -0.0215))
    cover = prism(
        "Soller | front plate with four counterbores",
        [(z, x) for x, z in edge],
        -0.0260,
        -0.02335,
        "ZX",
        group,
        "silver",
        0.00025,
    )
    for x, z in ((-0.0127, 0.0154), (0.0127, 0.0154), (-0.0110, -0.0160), (0.0110, -0.0160)):
        cutter = drum(
            "Temporary Soller counterbore",
            (x, -0.025, z),
            0.00330,
            0.008,
            group,
            "gun",
            (0, 1, 0),
            segments=32,
        )
        bpy.context.view_layer.update()
        op = cover.modifiers.new("Recessed fastener bore", "BOOLEAN")
        op.operation, op.solver, op.object = "DIFFERENCE", "EXACT", cutter
        bpy.context.view_layer.objects.active = cover
        bpy.ops.object.modifier_move_to_index(modifier=op.name, index=0)
        bpy.ops.object.modifier_apply(modifier=op.name)
        bpy.data.objects.remove(cutter, do_unlink=True)
        lathe(
            "Soller | counterbore chamfer",
            (x, -0.026, z),
            [(0.0022, -0.0018), (0.00331, -0.0018), (0.00331, -0.00001), (0.0022, -0.0011)],
            (0, -1, 0),
            group,
            "silver",
            32,
        )
        screw("Soller | recessed fastener", (x, -0.0243, z), group, (0, -1, 0), 0.00205)
    block(
        "Soller | lower locating ledge",
        (0, -0.0241, -0.02145),
        (0.032, 0.0060, 0.0013),
        group,
        "silver",
        0.0002,
    )
    drum("Soller | pilot hole", (0, -0.0248, -0.02077), 0.00075, 0.00008, group, "gun", segments=16)
    red_alignment_cross("Soller | red alignment cross", 0, -0.02607, 0.0089, 0.0020, group, math.pi / 4)
    side_print(
        "Soller | Soller slit 2.5 deg",
        "Soller\nslit\n2.5 deg",
        (0, -0.02607, -0.0028),
        0.0068,
        group,
        "ink",
        mesh_letters=True,
    )


def receiving_adapter(name, x, group):
    # The two wired adapters stay on the theta_d rail when the upper cartridges
    # are removed. Each has its own stepped leg, front socket and rail clamp.
    block(
        name + " | cassette saddle",
        (x, -0.001, -0.0264),
        (0.044, 0.063, 0.0095),
        group,
        "silver",
        0.0009,
    )
    side = [
        (-0.011, -0.031),
        (0.014, -0.031),
        (0.014, -0.048),
        (0.008, -0.061),
        (0.008, -0.078),
        (-0.010, -0.078),
        (-0.010, -0.065),
        (-0.011, -0.057),
    ]
    leg = prism(
        name + " | stepped adapter leg",
        [(z, x + u) for u, z in side],
        -0.019,
        0.020,
        "ZX",
        group,
        "alloy",
        0.0011,
    )
    notch = block(
        "Temporary adapter cable pocket",
        (x, -0.013, -0.0698),
        (0.0136, 0.028, 0.0204),
        group,
        "gun",
        0.0006,
    )
    cut_opening(leg, notch, "Recess for adapter cable")
    block(name + " | rail shoe", (x, 0, -0.082), (0.034, 0.071, 0.010), group, "silver", 0.0008)
    for u in (-0.0105, 0.0105):
        screw(name + " | shoe fixing", (x + u, -0.029, -0.07645), group, radius=0.0018)
    screw(name + " | cassette seat screw", (x, -0.03295, -0.0268), group, (0, -1, 0), 0.0017)


def receiving_plug(name, group, position):
    """A mated collar, black grip and strain relief pointing towards the operator."""
    out = (0, -1, 0)
    lathe(
        name + " | coupling collar",
        position,
        [(0.0030, 0.0018), (0.0056, 0.0018), (0.0056, 0.0047), (0.0050, 0.0054), (0.0030, 0.0054)],
        out,
        group,
        "gun",
        32,
    )
    lathe(
        name + " | moulded plug and strain relief",
        position,
        [
            (0.0027, 0.0046),
            (0.0052, 0.0046),
            (0.0052, 0.0115),
            (0.0045, 0.0128),
            (0.0033, 0.015),
            (0.0032, 0.0187),
            (0.0027, 0.0187),
        ],
        out,
        group,
        "seal",
        32,
    )
    for depth in (0.006, 0.008, 0.010):
        drum(
            name + " | grip rib",
            Vector(position) + Vector(out) * depth,
            0.00544,
            0.00065,
            group,
            "seal",
            out,
            segments=32,
        )
    drum(
        name + " | blue coupling ring",
        Vector(position) + Vector(out) * 0.0052,
        0.00583,
        0.00115,
        group,
        "coupling_blue",
        out,
        hole=0.0047,
        segments=40,
    )


def rounded_panel(name, cx, cz, width, height, radius, front, back, group, finish):
    rim = []
    for sx, sz, start in ((1, -1, -90), (1, 1, 0), (-1, 1, 90), (-1, -1, 180)):
        for j in range(8):
            a = math.radians(start + 90 * j / 7)
            x = cx + sx * (width / 2 - radius) + radius * math.cos(a)
            z = cz + sz * (height / 2 - radius) + radius * math.sin(a)
            rim.append((z, x))
    return prism(name, rim, front, back, "ZX", group, finish)


def receiving_wiring(group):
    panel = "SL_RECEIVING_PANEL"
    origin = Vector((0.286, -0.050, -0.120))
    axis(panel, group, origin)
    # HyPix-3000 installation manual, p. 10: one common four-position plate
    # and one separately mounted detector connector on the blue theta_d box.
    # The photo shows a common blue casting up to the rail, with its lower
    # detector-side corner cut back. Both socket banks sit inside its front face.
    nose = RECEIVING_RAIL_START + 0.007 - origin.x
    silhouette = [
        (nose, 0.025),
        (0.179, 0.025),
        (0.179, -0.002),
        (0.148, -0.030),
        (0.126, -0.034),
        (-0.031, -0.034),
        (-0.078, -0.026),
        (-0.145, -0.019),
        (nose, -0.012),
    ]
    cover = prism(
        "Receiving panel | full sloping blue cover",
        [(z, x) for x, z in silhouette],
        -0.0037,
        0.096,
        "ZX",
        panel,
        "indigo",
        0.0020,
    )
    for name, x, width, sockets in (
        ("four-way", 0, 0.099, (-0.036, -0.012, 0.012, 0.036)),
        ("detector", 0.115, 0.032, (0.115,)),
    ):
        cutter = rounded_panel(
            "Temporary panel recess", x, 0, width + 0.0018, 0.030, 0.0032, -0.012, 0.0042, panel, "gun"
        )
        cut_opening(cover, cutter, "Recessed " + name + " socket bank")
        trim = rounded_panel(
            name + " | thin white rounded rim",
            x,
            0,
            width,
            0.0276,
            0.0028,
            -0.0018,
            0.0015,
            panel,
            "legend_band",
        )
        window = rounded_panel(
            "Temporary legend band aperture",
            x,
            -0.00235,
            width - 0.0042,
            0.0192,
            0.0015,
            -0.010,
            0.010,
            panel,
            "gun",
        )
        cut_opening(trim, window, "Inset black connector field")
        field = rounded_panel(
            name + " | black recessed field",
            x,
            -0.00235,
            width - 0.0041,
            0.0193,
            0.0015,
            -0.0009,
            0.0020,
            panel,
            "seal",
        )
        for sx in sockets:
            cutter = drum(
                "Temporary connector opening",
                (sx, 0, 0),
                0.0058,
                0.015,
                panel,
                "seal",
                (0, 1, 0),
                segments=32,
            )
            cut_opening(field, cutter, "Socket opening")
    # Reuse the inherited SmartLab marking on the new front surface.
    badge = bpy.data.objects["Receiver | model ID print"]
    badge.location.y -= 0.02195
    # Each device-side position is on its own case or adapter foot. The open
    # ATT entry has just the socket, with its insert visible at the back.
    connections = [
        ("RS1", 0.250, (RECEIVING_SLIT_FACE + 0.007, -0.0435, -0.078), -0.156, -0.107),
        ("ROD", 0.274, (RECEIVING_PSA, 0.001, -0.064), -0.160, -0.096),
        ("RPS", 0.298, (RECEIVING_SOLLER, 0.001, -0.064), -0.164, -0.085),
        ("ATT", 0.322, None, None, None),
        ("DETECTOR", 0.401, (0.425, -0.0485, -0.028), -0.154, -0.093),
    ]
    for key, x, destination, low, front in connections:
        station = Vector((x, origin.y, origin.z))
        port = "SL_PORT_" + key
        axis(port, panel, station - origin)
        side_print(key + " | terminal name", key, (0, -0.00192, 0.01035), 0.00365, port, "seal")
        out = (0, -1, 0)
        drum(
            key + " | hex socket mounting nut",
            (0, -0.0006, 0),
            0.0076,
            0.0018,
            port,
            "gun",
            out,
            hole=0.0056,
            segments=6,
        )
        lathe(
            key + " | circular socket rim",
            (0, 0, 0),
            [
                (0.0048, 0),
                (0.0062, 0),
                (0.0062, 0.0025),
                (0.0057, 0.0034),
                (0.0050, 0.0034),
                (0.0048, 0.0028),
            ],
            out,
            port,
            "gun",
            40,
        )
        if destination is None:
            drum(
                "ATT | recessed socket insert",
                (0, -0.0005, 0),
                0.00495,
                0.0007,
                port,
                "seal",
                out,
                segments=40,
            )
            for i in range(5):
                a = math.tau * i / 5
                drum(
                    "ATT | contact well",
                    (0.00245 * math.cos(a), -0.00097, 0.00245 * math.sin(a)),
                    0.00062,
                    0.00024,
                    port,
                    "brass",
                    out,
                    hole=0.00041,
                    segments=16,
                )
            continue
        cable, device = "SL_CABLE_" + key, "SL_DEVICE_" + key
        axis(cable, port)
        delta = Vector(destination) - station
        axis(device, cable, delta)
        drum(
            key + " | device-side inlet",
            (0, 0.0002, 0),
            0.0044,
            0.0046,
            device,
            "gun",
            out,
            segments=6,
        )
        receiving_plug(key + " panel plug", cable, (0, 0, 0))
        jacket = "detector_wire" if key == "DETECTOR" else "wire"
        lathe(
            key + " | cable-entry sleeve",
            delta,
            [
                (0.0027, 0.0015),
                (0.0038, 0.0015),
                (0.0037, 0.0055),
                (0.00305, 0.010),
                (0.0029, 0.0188),
                (0.0027, 0.0188),
            ],
            out,
            cable,
            jacket,
            32,
        )
        sx, sy, sz = destination
        # Each lead leaves both connectors axially. The separate sag and a
        # slight outward loop at the detector let all four connections be traced.
        midpoint = (sx + x) / 2
        if key == "DETECTOR":
            midpoint += 0.026
        points = [
            (sx, sy - 0.0185, sz),
            (sx, sy - 0.026, sz - 0.0007),
            (sx + 0.06 * (midpoint - sx), 0.75 * front + 0.25 * (sy - 0.026), (sz + low) / 2),
            (midpoint, front, low + 0.001),
            (x + 0.18 * (midpoint - x), front + 0.004, low + 0.009),
            (x, -0.0775, origin.z - 0.009),
            (x, -0.0685, origin.z),
        ]
        signal_harness(
            key + " | continuous flexible lead",
            [Vector(p) - station for p in points],
            cable,
            jacket,
            0.0028,
        )


def fit_detector_guides():
    # The powder model's translation guides extend upstream into the new RPS
    # foot. Move only their front bearings and shorten the shafts at that end;
    # the HyPix carriage and the rear bearings stay on their original datums.
    for name in ("Detector rail | end pedestal", "Detector rail | end pedestal.002"):
        bpy.data.objects[name].location.x += 0.030

    # Retract the low end of each span along a lab axis, keeping its far face.
    # The rear accessory bed needs a lateral setback behind both adapter legs.
    for name, component, setback in (
        ("Detector rail | polished shaft", 0, 0.030),
        ("Detector rail | polished shaft.001", 0, 0.030),
        ("Detector rail | leadscrew", 0, 0.030),
        ("Receiver | lower electronics bay", 0, 0.030),
        ("Receiver | accessory mounting bed", 1, 0.011),
    ):
        obj = bpy.data.objects[name]
        world = obj.matrix_world.copy()
        limits = [(world @ Vector(corner))[component] for corner in obj.bound_box]
        far = max(limits)
        factor = 1 - setback / (far - min(limits))
        resize = Matrix.Identity(4)
        resize[component][component] = factor
        resize[component][3] = far * (1 - factor)
        obj.matrix_world = resize @ world


def make_receiving_optics():
    group = "SL_RECEIVING_OPTICS"
    axis(group, "SL_TWO_THETA_CHI")
    fit_detector_guides()
    optical_rail("Receiver | exchange rail", RECEIVING_RAIL_START, 0.305, group, height=-0.094)
    # In the front photo, the near edge of the indigo box is roughly 1.5
    # holder diameters from the sample centre. Its face projects slightly
    # beyond the white slit plate. Both faces belong to one fixed unit.
    slit = "SL_RECEIVING_SLIT"
    axis(slit, group, (RECEIVING_SLIT_FACE, 0, 0))
    block(
        "Receiving slit | fixed lower housing",
        (0.007, 0, -0.0515),
        (0.032, 0.087, 0.069),
        slit,
        "indigo",
        0.0025,
    )
    aperture(
        "Receiving slit | front wall",
        0,
        0.018,
        (-0.047, 0.046, -0.019, 0.024),
        (-0.014, 0.014, -0.009, 0.009),
        slit,
        "warm",
        0.0014,
    )
    aperture(
        "Receiving slit | gold inlet throat",
        0.002,
        0.009,
        (-0.014, 0.014, -0.009, 0.009),
        (-0.010, 0.010, -0.006, 0.006),
        slit,
        "brass",
        0.0003,
    )
    aperture(
        "Receiving slit | blade edges",
        0.012,
        0.016,
        (-0.014, 0.014, -0.009, 0.009),
        (-0.009, 0.009, -0.0015, 0.0015),
        slit,
        "gun",
        0.00015,
    )
    block(
        "Receiving slit | lower white step",
        (0.014, -0.040, -0.012),
        (0.031, 0.020, 0.010),
        slit,
        "warm",
        0.001,
    )
    block(
        "Receiving slit | position indicator",
        (0.009, -0.0471, 0.004),
        (0.0030, 0.00035, 0.018),
        slit,
        "gun",
        0.00015,
    )
    block(
        "Receiving slit | indicator pointer",
        (0.009, -0.04735, 0.005),
        (0.0025, 0.00016, 0.0012),
        slit,
        "silver",
        0,
    )
    left, right = "SL_RECEIVER_PSA", "SL_RECEIVER_SOLLER"
    for name, x, adapter, pedestal in (
        (left, RECEIVING_PSA, "ROD", "SL_ROD_ADAPTER"),
        (right, RECEIVING_SOLLER, "RPS", "SL_RPS_ADAPTER"),
    ):
        axis(name, group, (x, 0, 0))
        axis(pedestal, group)
        receiving_adapter(adapter, x, pedestal)
    axis("SL_PSA_OPEN", left)
    receiver_psa("SL_PSA_OPEN")
    for unit in (OUT_OF_PLANE_UNITS[1], INPLANE_UNITS[1]):
        axis(unit, right)
    receiver_soller(OUT_OF_PLANE_UNITS[1])
    receiver_half_degree_psa(INPLANE_UNITS[1])

    # The detector mounting portal, side guides, and feet ride on SL_DETECTOR_CARRIAGE
    # so the HyPix-3000 slides along the receiving rail (150–300 mm camera length).
    carriage = "SL_DETECTOR_CARRIAGE"
    aperture(
        "Detector holder | mounting portal",
        0.275,
        0.285,
        (-0.051, 0.051, -0.028, 0.032),
        (-0.041, 0.041, -0.021, 0.021),
        carriage,
        "silver",
        0.0012,
    )
    for y in (-0.047, 0.047):
        block(
            "Detector holder | guide cheek",
            (0.290, y, 0.002),
            (0.014, 0.007, 0.052),
            carriage,
            "warm",
            0.0008,
        )
        block(
            "Detector holder | open guide lip",
            (0.289, y * 0.924, 0.002),
            (0.003, 0.002, 0.050),
            carriage,
            "gun",
            0.0004,
        )
        block(
            "Detector holder | horizontal mount foot",
            (0.308, y, -0.031),
            (0.071, 0.013, 0.010),
            carriage,
            "silver",
            0.001,
        )
        for z in (-0.022, 0.025):
            screw("Detector holder | portal fixing", (0.2745, y, z), carriage, (-1, 0, 0), 0.002)
        block(
            "Detector holder | foot support",
            (0.284, y * 0.78, -0.061),
            (0.014, 0.024, 0.053),
            carriage,
            "alloy",
            0.001,
        )
    receiving_wiring(group)


def assigned_axis(section, name):
    if section in ("01", "02", "03"):
        return "SL_ENCLOSURE"
    if section == "05":
        if name.startswith(
            (
                "CBO |",
                "DS |",
                "SS |",
                "Incident | lower socket box",
                "Incident | plugged cable",
                "Incident | front plug ferrule",
                "Incident | return patch plate",
                "Incident | return socket",
                "Incident | patch box",
                "Incident | patch legend",
            )
        ):
            return None
        if name.startswith(
            ("Source | rear harness gland", "Source | cable landing", "Source | wall flange")
        ):
            return "SL_ENCLOSURE"
        return "SL_OMEGA"
    if section == "06":
        if name.startswith(
            (
                "RS1 |",
                "RS2 |",
                "Receiver | lower socket box",
                "Receiver | plugged cable",
                "Receiver | front plug ferrule",
                "Receiver | return patch plate",
                "Receiver | return socket",
                "Receiver | patch legend",
            )
        ):
            return None
        if name.startswith(
            (
                "HyPix",
                "Detector |",
                "Detector rail | linear bearing",
            )
        ):
            return "SL_DETECTOR_CARRIAGE"
        return "SL_TWO_THETA_CHI"
    if section == "04":
        if name.startswith(
            (
                "Attachment |",
                "Nose flange screw",
                "Receiver | transverse saddle",
                "Receiver | arm ",
                "Receiver | inset milled support",
                "Receiver-side | bed gusset",
            )
        ):
            return None
        if name.startswith(("Incident |", "Source-side |")):
            return "SL_OMEGA"
        if name.startswith("Receiver | accessory mounting bed"):
            return "SL_TWO_THETA_CHI"
        if name.startswith(("Receiver |", "Receiver-side |")):
            return "SL_THETA_D"
        return "SL_GONIO_BASE"
    return None


def adapt_original():
    global AXES, NEW_PARTS
    scene = bpy.context.scene
    scene.frame_set(60)  # Preserve the supplied open-door geometry.
    bpy.context.view_layer.update()
    transforms = {o.name: o.matrix_world.copy() for o in scene.objects}
    # Take a snapshot before adding rig objects or dropping obsolete collections.
    original = tuple((c, list(c.objects)) for c in bpy.data.collections)
    refs = {"SL_SOURCE_FOCUS": "Source focus R300.001", "SL_DETECTOR_CENTER": "Detector center R300.001"}
    offsets = {
        "SL_OMEGA": Matrix.Rotation(-ANGLE, 4, "Y"),
        "SL_THETA_D": Matrix.Rotation(ANGLE, 4, "Y"),
        "SL_TWO_THETA_CHI": Matrix.Rotation(ANGLE, 4, "Y"),
        "SL_DETECTOR_CARRIAGE": Matrix.Rotation(ANGLE, 4, "Y"),
    }
    center_offset = Matrix.Translation(-CENTER)
    AXES = collection("00 | Kinematic rig")
    NEW_PARTS = collection("07 | Thin-film mechanisms")
    axis("SL_ENCLOSURE")
    axis("SL_GONIO_BASE")
    axis("SL_Z_BASE")
    axis("SL_OMEGA")
    axis("SL_THETA_D")
    axis("SL_TWO_THETA_CHI", "SL_THETA_D")
    axis("SL_DETECTOR_CARRIAGE", "SL_TWO_THETA_CHI")
    axis("SL_Z")
    axis("SL_CHI", "SL_Z")
    axis("SL_PHI", "SL_CHI")
    axis("SL_RY", "SL_PHI")
    axis("SL_RX", "SL_RY")
    axis("SL_SAMPLE", "SL_RX")
    for name, ref in refs.items():
        parent = "SL_OMEGA" if name == "SL_SOURCE_FOCUS" else "SL_DETECTOR_CARRIAGE"
        # The reference collection is excluded from the dependency graph. Its
        # unparented empties retain their authored local positions.
        datum = bpy.data.objects[ref]
        assert datum.parent is None
        p = offsets[parent] @ center_offset @ datum.location
        target = Vector((-OPTICAL_RADIUS if name == "SL_SOURCE_FOCUS" else OPTICAL_RADIUS, 0, 0))
        if (p - target).length > 0.00001:
            raise ValueError(f"Unexpected optical datum {ref}: {p}")
        axis(name, parent, target)

    for coll, objects in original:
        section = coll.name[:2]
        assignments = {o.name: assigned_axis(section, o.name) for o in objects}
        for obj in objects:
            owner = assignments[obj.name]
            if owner is None:
                bpy.data.objects.remove(obj, do_unlink=True)
                continue
            # Keep the source assembly tree, e.g. the door frame retains its pane,
            # gasket, and handle and the fascia retains its front-panel markings.
            if obj.parent and assignments.get(obj.parent.name) == owner:
                continue
            obj.animation_data_clear()
            obj.parent = RIG[owner]
            obj.matrix_parent_inverse = Matrix.Identity(4)
            offset = offsets.get(owner, Matrix.Identity(4))
            obj.matrix_world = offset @ center_offset @ transforms[obj.name]
        if not coll.objects and not coll.children:
            bpy.data.collections.remove(coll)
        elif section == "04":
            coll.name = "04 | Coaxial goniometer and arm castings"
    for text in list(bpy.data.texts):
        bpy.data.texts.remove(text)
    for prop in list(scene.keys()):
        del scene[prop]
    scene.name = "SmartLab thin film"
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = 1
    scene.frame_set(1)
    scene.cursor.location = (0, 0, 0)
    bpy.context.view_layer.update()


def prepare_materials():
    names = {
        "indigo": "SmartLab deep indigo enamel.001",
        "warm": "Optics | warm-gray instrument enamel",
        "silver": "Optics | satin machined aluminum",
        "steel": "Optics | turned bright steel",
        "gun": "Optics | gunmetal",
        "seal": "Optics | molded elastomer",
        "brass": "Optics | nickel brass",
        "cyan": "SmartLab cyan.001",
        "yellow": "Safety yellow.001",
        "red": "EMO red.001",
    }
    PAINT.update({key: bpy.data.materials[name] for key, name in names.items()})
    PAINT["alloy"] = material("Stage | bead-blasted alloy", (0.39, 0.43, 0.46), 0.60, 0.35)
    PAINT["silicon"] = material("Sample | substrate edge", (0.20, 0.24, 0.30), 0.55, 0.28)
    PAINT["film"] = material("Sample | thin-film face", (0.065, 0.29, 0.37), 0.48, 0.22)
    PAINT["wire"] = material("Optics | violet control cable", (0.13, 0.14, 0.34), 0.08, 0.44)
    PAINT["ink"] = material("Optics | red inscription", (0.39, 0.005, 0.010), 0.025, 0.48)
    PAINT["blue_ink"] = material("Optics | blue inscription", (0.012, 0.031, 0.210), 0.035, 0.49)
    PAINT["detector_wire"] = material("HyPix | dark detector lead", (0.080, 0.074, 0.17), 0.08, 0.42)
    PAINT["legend_band"] = material("Connector | white legend strip", (0.82, 0.81, 0.76), 0.04, 0.49)
    PAINT["coupling_blue"] = material("Connector | blue coupling ring", (0.048, 0.105, 0.51), 0.10, 0.34)


def route_source_services():
    # The original hoses run from a fixed 20-degree pose to a fixed cabinet
    # landing. Retain the tube connections and lower bends. Route the moving
    # ends to the common theta spindle so that the cabinet landing stays fixed.
    for i, obj in enumerate(
        sorted(
            (o for o in bpy.data.objects if o.name.startswith("PhotonMax | service return")),
            key=lambda o: o.name,
        )
    ):
        spline = obj.data.splines[0]
        inv = obj.matrix_world.inverted()
        end = Vector((0, 0.278 + 0.010 * i, 0))
        for p, world in zip(
            list(spline.bezier_points)[-2:], ((-0.223 + 0.011 * i, 0.198, -0.225 - 0.008 * i), end)
        ):
            p.co = inv @ Vector(world)
            p.handle_left_type = p.handle_right_type = "AUTO"
        # The fixed supply enters the same spindle at the other end.
        origin = (-0.467 + 0.013 * i, 0.245, -0.220 + 0.009 * i)
        curve = bpy.data.curves.new("Cabinet supply", "CURVE")
        curve.dimensions = "3D"
        curve.resolution_u = 8
        curve.bevel_depth = 0.0038
        curve.bevel_resolution = 2
        path = curve.splines.new("BEZIER")
        points = (origin, (-0.40, 0.274, -0.242 + 0.009 * i), (-0.22, 0.306, -0.174 + 0.009 * i), end)
        path.bezier_points.add(len(points) - 1)
        for p, point in zip(path.bezier_points, points):
            p.co = point
            p.handle_left_type = p.handle_right_type = "AUTO"
        hose = bpy.data.objects.new("Cabinet | fixed service hose", curve)
        NEW_PARTS.objects.link(hose)
        hose.parent = RIG["SL_ENCLOSURE"]
        curve.materials.append(obj.data.materials[0])


def setup_native():
    scene = bpy.context.scene
    scene["Source file"] = "SmartLab_ASC6_v3.blend"
    scene["Source SHA256"] = SOURCE_SHA256
    scene["Nominal optical radius (m)"] = OPTICAL_RADIUS
    scene["Datum"] = "Upper centre of the film at zero height; lab +X points to the detector, +Z is up."
    scene["Thin-film geometry"] = (
        "Illustrative chi/phi/Z platform, crossed tip/tilt head and in-plane arm."
    )
    scene["Mechanism basis"] = (
        "SmartLab Instruction Manual, printed pp. 12, 16, 83 and 101; stage front photo."
    )
    scene["Optics basis"] = (
        "Supplied optics photos; SmartLab XE thin-film configuration, p. 3, items 7–9; "
        "SmartLab Instruction Manual, pp. 13, 15, 40–42, 50–51, 55–57, 62–64, 70, 79–81. "
        "SmartLab + HyPix-3000/3000HE System, pp. 9–12, shows the two adapter leads, RS1 and detector."
    )
    scene["Receiving order, sample to detector"] = (
        "Out-of-plane: PSA open, Soller slit 2.5 deg. In-plane: PSA open, In-plane PSA 0.5deg."
    )
    scene["Dimensional scope"] = (
        "Attachment envelopes, surface finishes and service routing are schematic."
    )
    scene.render.filepath = "//"
    studio = collection("08 | Inspection camera and lights")
    camera = bpy.data.cameras.new("Mechanism camera")
    view = bpy.data.objects.new("Thin-film goniometer", camera)
    studio.objects.link(view)
    camera.type = "ORTHO"
    camera.ortho_scale = 1.23
    camera.clip_start = 0.008
    view.location = (0.45, -1.5, 0.63)
    target = Vector((0, 0.055, -0.080))
    view.rotation_euler = (target - view.location).to_track_quat("-Z", "Y").to_euler()
    scene.camera = view
    for title, parent, eye, subject, fov in (
        ("RxRy head | both motor cases", "SL_PHI", (0.185, 0.187, 0.168), (0.012, 0.014, -0.038), 31),
        (
            "Z drive | front of sample holder",
            "SL_Z_BASE",
            (0.015, -0.480, 0.135),
            (0, -0.012, -0.045),
            27,
        ),
        (
            "Incident optics | installed cartridge",
            "SL_OMEGA",
            (0.018, -0.345, 0.180),
            (-0.180, -0.011, -0.009),
            31,
        ),
        (
            "Incident units | Ge and short cassette",
            "SL_INCIDENT_OPTICS",
            (-0.132, -0.179, 0.110),
            (-0.157, -0.025, 0.011),
            27,
        ),
        (
            "Receiving optics | open detector port",
            "SL_TWO_THETA_CHI",
            (-0.070, -0.320, 0.190),
            (0.217, -0.006, -0.010),
            31,
        ),
        (
            "Receiving units | PSA and Soller inscriptions",
            "SL_RECEIVING_OPTICS",
            (0.171, -0.165, 0.043),
            (0.193, -0.020, -0.008),
            28,
        ),
        (
            "Receiving panel | three optics leads and detector",
            "SL_RECEIVING_OPTICS",
            (0.288, -0.540, 0.041),
            (0.259, -0.038, -0.085),
            29,
        ),
    ):
        camera_data = bpy.data.cameras.new(title)
        detail_camera = bpy.data.objects.new(title, camera_data)
        studio.objects.link(detail_camera)
        detail_camera.parent = RIG[parent]
        detail_camera.location = eye
        detail_camera.rotation_euler = (
            (Vector(subject) - Vector(eye)).to_track_quat("-Z", "Y").to_euler()
        )
        camera_data.sensor_fit = "VERTICAL"
        camera_data.sensor_height = 32
        camera_data.lens = camera_data.sensor_height / (2 * math.tan(math.radians(fov / 2)))
        camera_data.clip_start = 0.001
    for label, where, energy, size in (
        ("Front softbox", (0.1, -1.4, 1.6), 130, 1.25),
        ("Left fill", (-1.4, -0.3, 0.62), 65, 1.1),
        ("Right rim", (0.8, 0.65, 1.15), 100, 0.9),
    ):
        light = bpy.data.lights.new(label, "AREA")
        light.energy, light.shape, light.size = energy, "DISK", size
        obj = bpy.data.objects.new(label, light)
        studio.objects.link(obj)
        obj.location = where
        obj.rotation_euler = (target - obj.location).to_track_quat("-Z", "Y").to_euler()
    scene.world = bpy.data.worlds.new("Studio ambient")
    scene.world.color = (0.21, 0.23, 0.25)
    scene.render.resolution_x, scene.render.resolution_y = 1152, 768
    scene.render.resolution_percentage = 100
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 24
    scene.render.film_transparent = False
    scene.view_settings.view_transform = "AgX"
    for screen in bpy.data.screens:
        for area in screen.areas:
            for space in area.spaces:
                if space.type == "FILE_BROWSER" and space.params:
                    # A saved workspace can contain a last-visited local folder.
                    space.params.directory = b"/" + b"_" * 240
                    space.params.directory = b"/"
            if area.type == "VIEW_3D":
                space = area.spaces.active
                space.region_3d.view_rotation = view.rotation_euler.to_quaternion()
                space.region_3d.view_location = target
                space.region_3d.view_distance = 1.30
                space.region_3d.view_perspective = "ORTHO"
                space.shading.color_type = "MATERIAL"
                space.overlay.show_overlays = False
                space.clip_start = 0.001
    # The full instrument is available as its own view layer. The opening view
    # focuses on the mechanisms without front door frames in the foreground.
    whole = bpy.context.view_layer
    whole.name = "Whole instrument"
    detail = scene.view_layers.new("Goniometer")
    for layer in detail.layer_collection.children:
        if layer.name[:2] in ("01", "02", "03"):
            layer.exclude = True
    # Put fixed service hoses and their wall fittings in the housing collection
    # so that both native views match the browser's enclosure switch.
    housing = next(c for c in bpy.data.collections if c.name.startswith("02 |"))
    for obj in list(scene.objects):
        if obj.parent == RIG["SL_ENCLOSURE"] and any(
            c == NEW_PARTS or c.name.startswith("05 |") for c in obj.users_collection
        ):
            for coll in list(obj.users_collection):
                coll.objects.unlink(obj)
            housing.objects.link(obj)
    # Use view-layer collection exclusions so both native configurations keep
    # their editable parts, while viewport, render and ray casts agree on the installed set.
    for collection_name, units in (
        (OUT_OF_PLANE_COLLECTION, OUT_OF_PLANE_UNITS),
        (INPLANE_COLLECTION, INPLANE_UNITS),
    ):
        target_collection = collection(collection_name)
        for name in units:
            unit = RIG[name]
            for part in (unit, *unit.children_recursive):
                for source in list(part.users_collection):
                    source.objects.unlink(part)
                target_collection.objects.link(part)
    for layout in (whole, detail):
        layout.layer_collection.children[INPLANE_COLLECTION].exclude = True
    inplane = scene.view_layers.new("In-plane optics")
    for entry in inplane.layer_collection.children:
        if entry.name[:2] in ("01", "02", "03") or entry.name == OUT_OF_PLANE_COLLECTION:
            entry.exclude = True
    RIG["SL_PSA_05"].rotation_euler.x = math.pi / 2
    scene.render.use_single_layer = True
    bpy.context.window.view_layer = detail
    bpy.ops.outliner.orphans_purge(do_recursive=True)


def web_material(original):
    # Preserve the native shader graphs in the .blend. The embedded GLB uses
    # their base PBR parameters and an inexpensive transparent shield window.
    shader = next((n for n in original.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
    color = original.diffuse_color
    metallic, rough = 0.05, 0.45
    if shader:
        color = shader.inputs["Base Color"].default_value
        metallic = shader.inputs["Metallic"].default_value
        rough = shader.inputs["Roughness"].default_value
    mat = material(original.name + " | web", tuple(color[:3]), metallic, rough)
    if "Clear shielding" in original.name:
        mat.node_tree.nodes["Principled BSDF"].inputs["Alpha"].default_value = 0.17
        mat.surface_render_method = "BLENDED"
        mat.use_backface_culling = True
    return mat


def export_browser(filepath):
    # Export a second scene built from evaluated meshes. One mesh per rigid
    # body allows the renderer to batch several hundred separately editable
    # fasteners, legends and covers without baking over the actuator hierarchy.
    native = bpy.context.scene
    bpy.context.window.view_layer = native.view_layers["Whole instrument"]
    bpy.context.view_layer.layer_collection.children[INPLANE_COLLECTION].exclude = False
    # The portable cassette is supplied in its neutral orientation; apply its
    # quarter-turn at installation. The editable file is already saved at this point.
    RIG["SL_PSA_05"].rotation_euler.x = 0
    bpy.context.view_layer.update()
    graph = bpy.context.evaluated_depsgraph_get()
    graph.update()
    delivery = bpy.data.scenes.new("SmartLab")
    nodes = {}
    for key, original in RIG.items():
        obj = bpy.data.objects.new("Web " + key, None)
        delivery.collection.objects.link(obj)
        obj.parent = nodes.get(original.parent.name) if original.parent else None
        obj.matrix_local = original.matrix_local.copy()
        nodes[key] = obj
    meshes = {}
    cache = {}
    for original in native.objects:
        if original.type not in ("MESH", "CURVE", "FONT"):
            continue
        parent = original.parent
        while parent and parent.name not in nodes:
            parent = parent.parent
        if parent is None:
            continue
        geo = bpy.data.meshes.new_from_object(original.evaluated_get(graph), depsgraph=graph)
        if not geo or not geo.polygons:
            if geo:
                bpy.data.meshes.remove(geo)
            continue
        for index, mat in enumerate(geo.materials):
            if mat:
                if mat not in cache:
                    cache[mat] = web_material(mat)
                geo.materials[index] = cache[mat]
        web_obj = bpy.data.objects.new("Baked part", geo)
        delivery.collection.objects.link(web_obj)
        # Join the evaluated vertices in the owning body's coordinates. Motor
        # cases have their own origins away from the common goniometer centre.
        web_obj.matrix_world = parent.matrix_world.inverted() @ original.matrix_world
        meshes.setdefault(parent.name, []).append(web_obj)
    bpy.context.window.scene = delivery
    layer = bpy.context.view_layer
    for key, parts in meshes.items():
        mesh = bpy.data.meshes.new(key + " body")
        merged = bpy.data.objects.new(key + " body", mesh)
        delivery.collection.objects.link(merged)
        bpy.ops.object.select_all(action="DESELECT")
        for obj in [*parts, merged]:
            obj.select_set(True)
        layer.objects.active = merged
        bpy.ops.object.join()
        merged.parent = nodes[key]
    # Native Blender IDs share a namespace with the derivative scene.
    for key, obj in nodes.items():
        RIG[key].name = "Native " + key
        obj.name = key
    bpy.ops.export_scene.gltf(
        filepath=str(filepath),
        export_format="GLB",
        use_active_scene=True,
        export_yup=True,
        export_texcoords=False,
        export_normals=True,
        export_animations=False,
        export_skins=False,
        export_morph=False,
        export_lights=False,
        export_cameras=False,
        export_extras=False,
    )
    # Export every mesh at real scale. Blender bakes a singular transform into
    # child nodes if zero scale is applied before export. glTF 2.0 has no core
    # visibility field, so set only the two parent scales in the finished JSON.
    data = filepath.read_bytes()
    length, kind = struct.unpack_from("<I4s", data, 12)
    if data[:4] != b"glTF" or kind != b"JSON":
        raise ValueError("Expected a glTF binary with a leading JSON chunk.")
    gltf = json.loads(data[20 : 20 + length])
    variants = {n["name"]: n for n in gltf["nodes"] if n.get("name") in INPLANE_UNITS}
    if set(variants) != set(INPLANE_UNITS):
        raise ValueError("The exported GLB is missing exchange cartridges.")
    for node in variants.values():
        node["scale"] = [0, 0, 0]
    payload = json.dumps(gltf, ensure_ascii=False, separators=(",", ":")).encode()
    payload += b" " * (-len(payload) % 4)
    tail = data[20 + length :]
    header = struct.pack("<4sIII4s", b"glTF", 2, 20 + len(payload) + len(tail), len(payload), b"JSON")
    filepath.write_bytes(header + payload + tail)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", required=True, type=Path, help="Supplied ASC-6 source .blend")
    parser.add_argument("--output", required=True, type=Path, help="Output directory")
    opts = parser.parse_args(sys.argv[sys.argv.index("--") + 1 :])
    source, output = opts.source.resolve(), opts.output.resolve()
    if source in (output / "smartlab-thin-film.blend", output / "smartlab.glb.gz"):
        raise ValueError("Choose an output directory that preserves the supplied source.")
    if hashlib.sha256(source.read_bytes()).hexdigest() != SOURCE_SHA256:
        raise ValueError("The source differs from SmartLab_ASC6_v3.blend used to register the rig.")
    output.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="smartlab-model-") as work:
        stage = Path(work)
        # Open a working copy and save clean derivative metadata.
        copied = stage / "SmartLab_ASC6_v3.blend"
        shutil.copyfile(source, copied)
        bpy.ops.wm.open_mainfile(filepath=str(copied), load_ui=False, use_scripts=False)
        adapt_original()
        prepare_materials()
        make_stage()
        make_inplane()
        make_incident_optics()
        make_receiving_optics()
        route_source_services()
        setup_native()
        blend = stage / "smartlab-thin-film.blend"
        bpy.ops.wm.save_as_mainfile(filepath=str(blend), compress=True, check_existing=False)
        glb = stage / "smartlab.glb"
        export_browser(glb)
        compressed = gzip.compress(glb.read_bytes(), compresslevel=9, mtime=0)
        # Both exports must succeed before replacing either previous artifact.
        with tempfile.TemporaryDirectory(prefix=".thin-film-", dir=output) as staging:
            pending = Path(staging)
            shutil.copyfile(blend, pending / blend.name)
            (pending / "smartlab.glb.gz").write_bytes(compressed)
            (pending / blend.name).replace(output / blend.name)
            (pending / "smartlab.glb.gz").replace(output / "smartlab.glb.gz")
        print(f"Web GLB: {glb.stat().st_size:,} bytes, {len(compressed):,} bytes gzip")


if __name__ == "__main__":
    main()
