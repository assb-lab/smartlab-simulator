"""Build the SmartLab thin-film rig in Blender. See models/README.md."""

import argparse
import gzip
import hashlib
import math
import shutil
import sys
import tempfile
from pathlib import Path

import bpy
from mathutils import Matrix, Vector

SOURCE_SHA256 = "d594e0d2d7a0a21afc44862b7ab46e2ce42cedfb7f0edd56261bb1ab7f89271c"
CENTER = Vector((0.0, -0.120, 1.235))
OPTICAL_RADIUS = 0.300
ANGLE = math.radians(20)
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


def make_stage():
    base, lift, chi, phi, ry, rx = "SL_GONIO_BASE", "SL_Z", "SL_CHI", "SL_PHI", "SL_RY", "SL_RX"
    # The coaxial drive face is 209 mm behind the beam centre in the original.
    drum("Stage adapter | rear register", (0, 0.201, 0), 0.077, 0.016, base, "silver", (0, 1, 0))
    block("Z | fixed slide body", (0, 0.172, -0.003), (0.125, 0.046, 0.095), base, "alloy", 0.007)
    for x in (-0.046, 0.046):
        block("Z | hardened guide", (x, 0.145, -0.004), (0.011, 0.014, 0.085), base, "steel")
        block("Z | carriage shoe", (x, 0.140, -0.005), (0.020, 0.021, 0.045), lift, "gun")
    block("Z | moving apron", (0, 0.133, -0.006), (0.126, 0.019, 0.077), lift, "warm", 0.004)
    for x in (-0.047, 0.047):
        for z in (-0.027, 0.015):
            screw("Z | mount", (x, 0.123, z), lift, (0, -1, 0))
    block("Z | leadscrew housing", (0.073, 0.157, -0.006), (0.021, 0.033, 0.071), base, "indigo", 0.003)
    drum("Z | drive cap", (0.073, 0.157, 0.030), 0.009, 0.003, base, "steel")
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
    drum("RxRy | upper platen", (0, 0, -0.018), 0.041, 0.009, rx, "silver", hole=0.010)
    drum("Wafer plate | removable spacer", (0, 0, -0.011), 0.031, 0.006, rx, "gun")
    drum("Wafer plate | turned rim", (0, 0, -0.0074), 0.047, 0.0032, rx, "steel")
    drum("Wafer plate | face", (0, 0, -0.0042), 0.047, 0.0032, rx, "alloy")
    drum("Wafer plate | recessed chuck", (0, 0, -0.0023), 0.035, 0.0008, rx, "gun")
    for a in (35, 145, 225, 315):
        t = math.radians(a)
        screw(
            "Wafer plate | countersunk screw",
            (0.040 * math.cos(t), 0.040 * math.sin(t), -0.00265),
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
    for x, z in ((0.145, -0.091), (0.325, -0.083), (0.430, -0.083)):
        block(
            "2theta-chi | optics bed support",
            (x, 0.048, z),
            (0.031, 0.056, 0.091),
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


def assigned_axis(section, name):
    if section in ("01", "02", "03"):
        return "SL_ENCLOSURE"
    if section == "05":
        if name.startswith(
            ("Source | rear harness gland", "Source | cable landing", "Source | wall flange")
        ):
            return "SL_ENCLOSURE"
        return "SL_OMEGA"
    if section == "06":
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
    }
    center_offset = Matrix.Translation(-CENTER)
    AXES = collection("00 | Kinematic rig")
    NEW_PARTS = collection("07 | Thin-film mechanisms")
    axis("SL_ENCLOSURE")
    axis("SL_GONIO_BASE")
    axis("SL_OMEGA")
    axis("SL_THETA_D")
    axis("SL_TWO_THETA_CHI", "SL_THETA_D")
    axis("SL_Z")
    axis("SL_CHI", "SL_Z")
    axis("SL_PHI", "SL_CHI")
    axis("SL_RY", "SL_PHI")
    axis("SL_RX", "SL_RY")
    axis("SL_SAMPLE", "SL_RX")
    for name, ref in refs.items():
        parent = "SL_OMEGA" if name == "SL_SOURCE_FOCUS" else "SL_TWO_THETA_CHI"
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
    }
    PAINT.update({key: bpy.data.materials[name] for key, name in names.items()})
    PAINT["alloy"] = material("Stage | bead-blasted alloy", (0.39, 0.43, 0.46), 0.60, 0.35)
    PAINT["silicon"] = material("Sample | substrate edge", (0.20, 0.24, 0.30), 0.55, 0.28)
    PAINT["film"] = material("Sample | thin-film face", (0.065, 0.29, 0.37), 0.48, 0.22)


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
    scene["Mechanism basis"] = "SmartLab Instruction Manual, printed pp. 12, 83 and 101."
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
    head_camera = bpy.data.cameras.new("Crossed motors camera")
    head_view = bpy.data.objects.new("RxRy head | both motor cases", head_camera)
    studio.objects.link(head_view)
    head_view.parent = RIG["SL_PHI"]
    head_view.location = (0.185, 0.187, 0.168)
    head_view.rotation_euler = (
        (Vector((0.012, 0.014, -0.038)) - head_view.location).to_track_quat("-Z", "Y").to_euler()
    )
    head_camera.sensor_fit = "VERTICAL"
    head_camera.sensor_height = 32
    head_camera.lens = head_camera.sensor_height / (2 * math.tan(math.radians(31 / 2)))
    head_camera.clip_start = 0.001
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
