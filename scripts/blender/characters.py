# Builds the chunky low-poly characters for Zombieland inside Blender and exports them as GLBs.
#
# Run inside Blender (Scripting tab, or through the Blender MCP):
#   ns = {'__name__': 'characters'}; exec(compile(open(PATH).read(), PATH, 'exec'), ns)
#   ns['build'](); ns['export']('.../public/models/zombies.glb')
#   ns['build_survivors'](); ns['export_survivors']('.../public/models/survivors.glb')
#
# Zombies: one armature ("ZombieRig") shared by four skinned meshes (Zombie_walker, Zombie_runner,
# Zombie_spitter, Zombie_brute) and three clips (Walk, Attack, Die).
# Survivors: the same skeleton layout ("SurvivorRig") shared by four meshes (Survivor_0..3, one
# per player colour) and three clips (Idle, Run, Down).
# Every box is weighted to exactly one bone, so limbs stay rigid and blocky like the rest of the game.
#
# Conventions: metres, feet on z = 0, character faces +Y in Blender (which becomes -Z in glTF,
# the direction the client's yawOf() points along). The character's right side is +X (".R").
import math

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector

COLL = 'Zombies'
RIG = 'ZombieRig'
VARIANTS = ['walker', 'runner', 'spitter', 'brute']
FPS = 24

# name: (head, tail, parent). Side bones are expanded to .R (+X) and .L (-X).
BONES = [
    ('root', (0, 0, 0.95), (0, 0, 1.08), None),
    ('spine', (0, 0, 1.08), (0, 0, 1.5), 'root'),
    ('head', (0, 0, 1.5), (0, 0, 1.9), 'spine'),
    ('upperarm', (0.36, 0, 1.42), (0.36, 0, 1.1), 'spine'),
    ('forearm', (0.36, 0, 1.1), (0.36, 0, 0.78), 'upperarm'),
    ('thigh', (0.13, 0, 0.95), (0.13, 0, 0.5), 'root'),
    ('shin', (0.13, 0, 0.5), (0.13, 0, 0.0), 'thigh'),
]
SIDED = {'upperarm', 'forearm', 'thigh', 'shin'}

# Skin/eye colours mirror FP.ENEMY in public/js/shared.js; the client re-tints Skin*, Eye and
# Glow at runtime, so these are mainly for looking at the models in Blender.
SKIN = {'walker': 0x6f9450, 'runner': 0x9e9e63, 'spitter': 0x7cb342, 'brute': 0x6d4c72}
EYE = {'walker': 0xff1a1a, 'runner': 0xff1a1a, 'spitter': 0xc6ff00, 'brute': 0xff4081}
CLOTH = {'walker': 0x46586b, 'runner': 0x5a3b34, 'spitter': 0x6b6641, 'brute': 0x2f2a3d}
COMMON = {
    'Pants': 0x3b3229, 'Dark': 0x15120f, 'Blood': 0x7a0f0f, 'Bone': 0xd8d2b8, 'Flesh': 0xb0586a,
}


def _lin(c):
    c /= 255.0
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _rgba(hexv):
    return (_lin((hexv >> 16) & 255), _lin((hexv >> 8) & 255), _lin(hexv & 255), 1.0)


def _material(name, hexv, emissive=0.0):
    mat = bpy.data.materials.get(name) or bpy.data.materials.new(name)
    try:
        mat.use_nodes = True
    except Exception:
        pass
    bsdf = next(n for n in mat.node_tree.nodes if n.type == 'BSDF_PRINCIPLED')
    col = _rgba(hexv)
    bsdf.inputs['Base Color'].default_value = col
    bsdf.inputs['Roughness'].default_value = 0.85
    bsdf.inputs['Metallic'].default_value = 0.0
    if emissive:
        bsdf.inputs['Emission Color'].default_value = col
        bsdf.inputs['Emission Strength'].default_value = emissive
    mat.diffuse_color = col
    return mat


def _bone_names():
    out = []
    for name, _h, _t, _p in BONES:
        out += [name + '.R', name + '.L'] if name in SIDED else [name]
    return out


def _clear(rig_name=RIG, mesh_prefix='Zombie_', action_prefix='Z_', coll_name=COLL):
    for o in list(bpy.data.objects):
        if o.name == rig_name or o.name.startswith(mesh_prefix):
            bpy.data.objects.remove(o, do_unlink=True)
    for m in list(bpy.data.meshes):
        if m.name.startswith(mesh_prefix) and m.users == 0:
            bpy.data.meshes.remove(m)
    for a in list(bpy.data.armatures):
        if a.name.startswith(rig_name) and a.users == 0:
            bpy.data.armatures.remove(a)
    for a in list(bpy.data.actions):
        if a.name.startswith(action_prefix):
            bpy.data.actions.remove(a)
    coll = bpy.data.collections.get(coll_name)
    if not coll:
        coll = bpy.data.collections.new(coll_name)
        bpy.context.scene.collection.children.link(coll)
    return coll


def _build_rig(coll, rig_name=RIG):
    arm = bpy.data.armatures.new(rig_name)
    obj = bpy.data.objects.new(rig_name, arm)
    coll.objects.link(obj)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.mode_set(mode='EDIT')
    made = {}
    for name, head, tail, parent in BONES:
        for sx, suffix in ((1, '.R'), (-1, '.L')) if name in SIDED else ((1, ''),):
            b = arm.edit_bones.new(name + suffix)
            b.head = (head[0] * sx, head[1], head[2])
            b.tail = (tail[0] * sx, tail[1], tail[2])
            b.roll = 0
            if parent:
                b.parent = made[parent + suffix] if parent in SIDED else made[parent]
            made[name + suffix] = b
    bpy.ops.object.mode_set(mode='OBJECT')
    return obj


class Builder:
    """Accumulates boxes into one mesh, each weighted to a single bone."""

    def __init__(self, variant):
        self.variant = variant
        self.name = 'Zombie_' + variant
        self.bm = bmesh.new()
        self.dl = self.bm.verts.layers.deform.verify()
        self.groups = _bone_names()
        self.mats = []

    def mat(self, name):
        if name == 'Skin':
            m = _material('Skin_' + self.variant, SKIN[self.variant])
        elif name == 'Cloth':
            m = _material('Cloth_' + self.variant, CLOTH[self.variant])
        elif name == 'Eye':
            m = _material('Eye_' + self.variant, EYE[self.variant], 4.0)
        elif name == 'Glow':
            m = _material('Glow_' + self.variant, EYE[self.variant], 2.0)
        else:
            m = _material(name, COMMON[name])
        if m not in self.mats:
            self.mats.append(m)
        return self.mats.index(m)

    def box(self, bone, mat, center, size, top=(1, 1), bottom=(1, 1), rot=None):
        """Box of `size` at `center`; top/bottom scale those faces in x,y for tapering."""
        gi = self.groups.index(bone)
        mi = self.mat(mat)
        verts = bmesh.ops.create_cube(self.bm, size=1.0)['verts']
        R = Euler([math.radians(a) for a in rot], 'XYZ').to_matrix() if rot else None
        c = Vector(center)
        for v in verts:
            s = top if v.co.z > 0 else bottom
            co = Vector((v.co.x * size[0] * s[0], v.co.y * size[1] * s[1], v.co.z * size[2]))
            v.co = (R @ co if R else co) + c
            v[self.dl][gi] = 1.0
        for f in {f for v in verts for f in v.link_faces}:
            f.material_index = mi

    def finish(self, coll, rig):
        name = self.name
        mesh = bpy.data.meshes.new(name)
        bmesh.ops.recalc_face_normals(self.bm, faces=self.bm.faces)
        obj = bpy.data.objects.new(name, mesh)
        for g in self.groups:
            obj.vertex_groups.new(name=g)
        for m in self.mats:
            mesh.materials.append(m)
        self.bm.to_mesh(mesh)
        self.bm.free()
        coll.objects.link(obj)
        obj.parent = rig
        mod = obj.modifiers.new('Armature', 'ARMATURE')
        mod.object = rig
        return obj


# Proportions. tw/td torso width/depth, sh shoulder flare, arm/leg limb thickness, head scale.
SHAPE = {
    'walker': dict(tw=0.50, td=1.0, sh=1.14, arm=1.0, leg=1.0, head=1.0),
    'runner': dict(tw=0.40, td=0.85, sh=1.18, arm=0.8, leg=0.85, head=0.92),
    'spitter': dict(tw=0.50, td=1.1, sh=1.0, arm=0.9, leg=1.0, head=1.08),
    'brute': dict(tw=0.70, td=1.35, sh=1.34, arm=1.7, leg=1.4, head=0.84),
}


def _build_variant(variant, coll, rig):
    P = SHAPE[variant]
    b = Builder(variant)
    tw, td, sh, A, L, H = P['tw'], P['td'], P['sh'], P['arm'], P['leg'], P['head']
    front = 0.15 * td  # y of the torso's front face
    torso_mat = 'Cloth' if variant in ('walker',) else 'Skin'

    # ---- pelvis + torso
    b.box('root', 'Pants', (0, 0, 1.0), (tw * 0.92, 0.27 * td, 0.2))
    b.box('spine', torso_mat, (0, 0, 1.29), (tw, 0.3 * td, 0.42), top=(sh, 1.05))

    if variant == 'walker':
        # torn shirt: ragged hem, open wound with ribs showing
        b.box('root', 'Cloth', (-0.14, 0.0, 1.06), (0.2, 0.3, 0.1))
        b.box('root', 'Cloth', (0.16, 0.0, 1.03), (0.16, 0.3, 0.14))
        b.box('spine', 'Blood', (-0.1, front + 0.004, 1.23), (0.2, 0.02, 0.2))
        for i in range(3):
            b.box('spine', 'Bone', (-0.1, front + 0.016, 1.17 + i * 0.06), (0.15, 0.02, 0.022))
        b.box('spine', 'Blood', (0.13, front + 0.004, 1.4), (0.1, 0.02, 0.08))
    elif variant == 'runner':
        # starved bare chest: dark rib lines, shredded rag round the waist
        for sx in (1, -1):
            for i in range(3):
                b.box('spine', 'Dark', (sx * 0.1, front * 1.02 + 0.004, 1.2 + i * 0.065), (0.13, 0.015, 0.02))
        b.box('root', 'Cloth', (0.0, 0.0, 1.07), (tw * 0.98, 0.3 * td, 0.07))
        b.box('root', 'Cloth', (0.12, 0.02, 1.0), (0.14, 0.3 * td, 0.12))
    elif variant == 'spitter':
        # bloated belly, grubby vest, glowing acid boils
        b.box('spine', 'Skin', (0, 0.07, 1.2), (tw * 1.12, 0.46, 0.3), top=(0.9, 0.85), bottom=(0.85, 0.8))
        b.box('spine', 'Cloth', (0, -0.005, 1.4), (tw * 1.04, 0.33 * td, 0.22))
        b.box('spine', 'Glow', (0.2, 0.02, 1.54), (0.13, 0.13, 0.11))
        b.box('spine', 'Glow', (-0.17, -0.1, 1.52), (0.1, 0.1, 0.09))
        b.box('spine', 'Glow', (-0.12, 0.3, 1.2), (0.1, 0.03, 0.1))
        b.box('spine', 'Glow', (0.1, 0.3, 1.13), (0.07, 0.03, 0.07))
    elif variant == 'brute':
        # slab of a torso with overall straps and a belt
        for sx in (1, -1):
            b.box('spine', 'Cloth', (sx * 0.2, 0, 1.31), (0.12, 0.3 * td + 0.03, 0.44), top=(1.0, 1.06))
        b.box('root', 'Cloth', (0, 0, 1.09), (tw * 0.96, 0.27 * td + 0.03, 0.08))
        b.box('spine', 'Blood', (-0.02, front + 0.004, 1.3), (0.2, 0.02, 0.12))

    # ---- arms (rest pose: hanging straight down)
    for sx, s in ((1, '.R'), (-1, '.L')):
        x = sx * (tw * sh / 2 + 0.075 * A)
        sleeve = 'Cloth' if variant == 'walker' else 'Skin'
        b.box('upperarm' + s, sleeve, (x, 0, 1.37), (0.17 * A, 0.19 * A, 0.18))
        b.box('upperarm' + s, 'Skin', (x, 0, 1.19), (0.15 * A, 0.17 * A, 0.18))
        fa = 1.25 if variant == 'brute' else 1.0
        stump = variant == 'walker' and sx == -1  # walker has lost its left hand
        if stump:
            b.box('forearm' + s, 'Skin', (x, 0, 1.0), (0.14, 0.16, 0.2))
            b.box('forearm' + s, 'Blood', (x, 0, 0.89), (0.12, 0.14, 0.03))
            b.box('forearm' + s, 'Bone', (x, 0, 0.83), (0.045, 0.045, 0.1))
        else:
            b.box('forearm' + s, 'Skin', (x, 0, 0.95), (0.14 * A * fa, 0.16 * A * fa, 0.3))
            hand = 1.35 if variant == 'brute' else 1.1
            hmat = 'Blood' if variant in ('runner', 'brute') else 'Skin'
            b.box('forearm' + s, hmat, (x, 0.01, 0.73), (0.14 * A * hand, 0.17 * A * hand, 0.15 * hand))
        if variant == 'runner':  # long claws
            for k in (-1, 0, 1):
                b.box('forearm' + s, 'Bone', (x + k * 0.04, 0.02, 0.61), (0.022, 0.03, 0.1), bottom=(0.4, 0.4))

    # ---- legs
    for sx, s in ((1, '.R'), (-1, '.L')):
        x = sx * 0.13 * (1 + (L - 1) * 0.8)
        b.box('thigh' + s, 'Pants', (x, 0, 0.725), (0.2 * L, 0.22 * L, 0.45))
        torn = variant == 'walker' and sx == 1
        bare = torn or variant == 'runner'
        b.box('shin' + s, 'Skin' if bare else 'Pants', (x, 0, 0.3), (0.17 * L, 0.19 * L, 0.4))
        if torn:
            b.box('shin' + s, 'Pants', (x, 0, 0.47), (0.19, 0.21, 0.08))
            b.box('shin' + s, 'Blood', (x, 0.097, 0.3), (0.1, 0.02, 0.12))
        b.box('shin' + s, 'Skin' if bare else 'Dark', (x, 0.06, 0.05), (0.19 * L, 0.33 * L, 0.1))

    # ---- head. Brute's sits low and forward between its shoulders.
    hy, z0 = (0.07, 1.5) if variant == 'brute' else (0.0, 1.56)
    hz = lambda k: z0 + k * H
    b.box('head', 'Skin', (0, hy, 1.53), (0.17, 0.17, 0.1))  # neck
    skull_w = 0.34 if variant == 'runner' else 0.38
    b.box('head', 'Skin', (0, hy, hz(0.27)), (skull_w * H, 0.4 * H, 0.32 * H), top=(0.94, 0.94))
    face = hy + 0.2 * H  # y of the face plane
    # brow ridge + sunken sockets + glowing eyes
    b.box('head', 'Skin', (0, face, hz(0.365)), (skull_w * H * 0.96, 0.05 * H, 0.05 * H))
    for sx in (1, -1):
        b.box('head', 'Dark', (sx * 0.09 * H, face + 0.002, hz(0.29)), (0.12 * H, 0.012, 0.1 * H))
        b.box('head', 'Eye', (sx * 0.09 * H, face + 0.012, hz(0.29)), (0.075 * H, 0.012, 0.06 * H))

    if variant == 'spitter':
        # jaw hangs wide open over a swollen, glowing throat sack
        b.box('head', 'Skin', (0, hy + 0.03, hz(-0.02)), (0.3 * H, 0.34 * H, 0.09 * H))
        b.box('head', 'Dark', (0, face - 0.02, hz(0.075)), (0.24 * H, 0.06, 0.11 * H))
        b.box('head', 'Glow', (0, face - 0.01, hz(0.06)), (0.16 * H, 0.05, 0.05 * H))
        b.box('head', 'Bone', (0, face + 0.005, hz(0.12)), (0.22 * H, 0.02, 0.025 * H))
        b.box('head', 'Glow', (0, 0.15, 1.5), (0.26, 0.16, 0.16))
    elif variant == 'brute':
        # heavy underbite with two tusks
        b.box('head', 'Skin', (0, hy + 0.05, hz(0.05)), (0.42 * H, 0.4 * H, 0.14 * H))
        b.box('head', 'Dark', (0, hy + 0.05 + 0.2 * H, hz(0.1)), (0.26 * H, 0.012, 0.035 * H))
        for sx in (1, -1):
            b.box('head', 'Bone', (sx * 0.13 * H, hy + 0.04 + 0.2 * H, hz(0.15)), (0.05 * H, 0.05 * H, 0.1 * H), top=(0.4, 0.4))
    else:
        b.box('head', 'Skin', (0, hy + 0.025, hz(0.05)), (0.3 * H, 0.33 * H, 0.11 * H))
        b.box('head', 'Dark', (0, face - 0.012, hz(0.115)), (0.22 * H, 0.03, 0.045 * H))
        b.box('head', 'Bone', (0, face - 0.002, hz(0.13)), (0.2 * H, 0.02, 0.022 * H))
        b.box('head', 'Blood', (0.02, hy + 0.025 + 0.165 * H + 0.004, hz(0.04)), (0.15 * H, 0.02, 0.08 * H))

    if variant == 'walker':  # chunk of skull missing, brain showing
        b.box('head', 'Flesh', (0.09, -0.03, hz(0.44)), (0.17, 0.22, 0.05))
        b.box('head', 'Blood', (0.175, -0.03, hz(0.36)), (0.03, 0.16, 0.1))
    return b.finish(coll, rig)


# ------------------------------------------------------------------ animation
# Poses are written as XYZ euler degrees in *armature* axes (X = character's right, Y = forward,
# Z = up), relative to the parent, then converted into each bone's own rest frame. For a limb
# hanging down, +X swings it forward; for the upright spine, -X leans forward.
def _key(rig, frame, pose, root_loc=(0, 0, 0), prev=None):
    prev = prev if prev is not None else {}
    for pb in rig.pose.bones:
        e = pose.get(pb.name, (0, 0, 0))
        R = pb.bone.matrix_local.to_3x3()
        Q = Euler([math.radians(a) for a in e], 'XYZ').to_matrix()
        q = (R.inverted() @ Q @ R).to_quaternion()
        if pb.name in prev and prev[pb.name].dot(q) < 0:
            q.negate()
        prev[pb.name] = q.copy()
        pb.rotation_mode = 'QUATERNION'
        pb.rotation_quaternion = q
        pb.keyframe_insert('rotation_quaternion', frame=frame)
        if pb.name == 'root':
            pb.location = R.inverted() @ Vector(root_loc)
            pb.keyframe_insert('location', frame=frame)
    return prev


def _mirror(pose):
    out = {}
    for name, (x, y, z) in pose.items():
        if name.endswith('.R'):
            name = name[:-2] + '.L'
        elif name.endswith('.L'):
            name = name[:-2] + '.R'
        out[name] = (x, -y, -z)
    return out


def _clip(rig, name, keys, prefix='Z_'):
    """keys: list of (frame, pose, root_loc)."""
    act = bpy.data.actions.new(prefix + name)
    rig.animation_data.action = act
    prev = {}
    for frame, pose, loc in keys:
        _key(rig, frame, pose, loc, prev)
    track = rig.animation_data.nla_tracks.new()
    track.name = name
    rig.animation_data.action = None
    strip = track.strips.new(name, 1, act)
    strip.name = name
    track.mute = True
    return act


def _animate(rig):
    bpy.context.scene.render.fps = FPS
    rig.animation_data_create()

    # Arms stay reached out in front the whole time; that silhouette is what reads as "zombie".
    arms = {
        'upperarm.R': (82, 0, 0), 'forearm.R': (12, 0, 0),
        'upperarm.L': (64, 0, 0), 'forearm.L': (26, 0, 0),
    }
    contact = dict(arms, **{
        'spine': (-13, 5, 7), 'head': (6, -12, -6),
        'thigh.R': (30, 0, 0), 'shin.R': (-6, 0, 0),
        'thigh.L': (-24, 0, 0), 'shin.L': (-26, 0, 0),
    })
    passing = dict(arms, **{
        'spine': (-9, 0, 0), 'head': (2, -14, 0),
        'upperarm.R': (76, 0, 0), 'upperarm.L': (70, 0, 0),
        'thigh.R': (4, 0, 0), 'shin.R': (0, 0, 0),
        'thigh.L': (10, 0, 0), 'shin.L': (-58, 0, 0),
    })
    # Mirror the legs/torso for the second half but keep the lopsided arms and head tilt.
    keep = ('upperarm.R', 'forearm.R', 'upperarm.L', 'forearm.L')
    contact2 = _mirror(contact)
    passing2 = _mirror(passing)
    for k in keep:
        contact2[k] = contact[k]
        passing2[k] = passing[k]
    contact2['head'] = (6, -12, 6)
    passing2['head'] = (2, -10, 0)
    _clip(rig, 'Walk', [
        (1, contact, (0, 0, -0.03)), (7, passing, (0, 0, 0.012)),
        (13, contact2, (0, 0, -0.03)), (19, passing2, (0, 0, 0.012)),
        (25, contact, (0, 0, -0.03)),
    ])

    stance = {'thigh.R': (14, 0, 0), 'shin.R': (-8, 0, 0), 'thigh.L': (-14, 0, 0), 'shin.L': (-10, 0, 0)}
    ready = dict(stance, **arms, **{'spine': (-10, 0, 0), 'head': (4, -10, 0)})
    windup = dict(stance, **{
        'spine': (10, 0, 0), 'head': (-12, -6, 0),
        'upperarm.R': (150, 0, 0), 'forearm.R': (30, 0, 0),
        'upperarm.L': (140, 0, 0), 'forearm.L': (36, 0, 0),
    })
    slam = dict(stance, **{
        'spine': (-34, 0, 0), 'head': (22, -4, 0),
        'upperarm.R': (58, 0, 0), 'forearm.R': (6, 0, 0),
        'upperarm.L': (50, 0, 0), 'forearm.L': (10, 0, 0),
        'thigh.R': (26, 0, 0), 'shin.R': (-24, 0, 0),
    })
    _clip(rig, 'Attack', [
        (1, ready, (0, 0, -0.02)), (6, windup, (0, 0, 0.0)),
        (9, slam, (0, 0.05, -0.07)), (12, slam, (0, 0.05, -0.07)), (17, ready, (0, 0, -0.02)),
    ])

    stagger = {
        'root': (22, 0, 0), 'spine': (14, 0, 6), 'head': (-20, 0, 0),
        'upperarm.R': (60, -30, 0), 'forearm.R': (30, 0, 0),
        'upperarm.L': (40, 34, 0), 'forearm.L': (30, 0, 0),
        'thigh.R': (16, 0, 0), 'shin.R': (-50, 0, 0), 'thigh.L': (-6, 0, 0), 'shin.L': (-40, 0, 0),
    }
    down = {
        'root': (88, 0, 0), 'spine': (4, 0, 0), 'head': (-8, 0, 14),
        'upperarm.R': (10, -62, 0), 'forearm.R': (0, -14, 0),
        'upperarm.L': (16, 50, 0), 'forearm.L': (0, 20, 0),
        'thigh.R': (4, -10, 0), 'shin.R': (-4, 0, 0), 'thigh.L': (10, 14, 0), 'shin.L': (-16, 0, 0),
    }
    _clip(rig, 'Die', [
        (1, ready, (0, 0, -0.02)), (6, stagger, (0, -0.08, -0.22)),
        (13, down, (0, -0.2, -0.8)), (15, down, (0, -0.2, -0.77)), (17, down, (0, -0.2, -0.8)),
    ])

    for pb in rig.pose.bones:
        pb.rotation_quaternion = (1, 0, 0, 0)
        pb.location = (0, 0, 0)


def _finish_build(rig, objs, spread):
    if rig.mode != 'OBJECT':  # an armature left in edit mode shows only its rest pose
        bpy.context.view_layer.objects.active = rig
        bpy.ops.object.mode_set(mode='OBJECT')
    # Only spread them out to look at the rest pose: the meshes share one skeleton, so an
    # offset mesh swings around bones that are no longer inside it once a clip plays.
    for i, o in enumerate(objs):
        o.location.x = (i - (len(objs) - 1) / 2) * spread
    return rig, objs


def build(spread=0.0):
    """Rebuild the zombies. `spread` spaces the variants out in X for viewing (export resets it)."""
    cube = bpy.data.objects.get('Cube')
    if cube and cube.type == 'MESH' and len(cube.data.vertices) == 8:
        bpy.data.objects.remove(cube, do_unlink=True)  # Blender's default startup cube
    coll = _clear()
    rig = _build_rig(coll)
    objs = [_build_variant(v, coll, rig) for v in VARIANTS]
    _animate(rig)
    return _finish_build(rig, objs, spread)


def export(path, rig_name=RIG, mesh_names=None):
    rig = bpy.data.objects[rig_name]
    objs = [bpy.data.objects[n] for n in (mesh_names or ['Zombie_' + v for v in VARIANTS])]
    saved = [o.location.copy() for o in objs]
    for o in objs:
        o.location = (0, 0, 0)
    for o in bpy.context.view_layer.objects:
        o.select_set(o == rig or o in objs)
    bpy.context.view_layer.objects.active = rig
    for t in rig.animation_data.nla_tracks:
        t.mute = False
    try:
        bpy.ops.export_scene.gltf(
            filepath=path, export_format='GLB', use_selection=True, export_yup=True,
            export_animations=True, export_animation_mode='NLA_TRACKS', export_skins=True,
            export_frame_range=False, export_cameras=False, export_lights=False,
        )
    finally:
        for t in rig.animation_data.nla_tracks:
            t.mute = True
        for o, loc in zip(objs, saved):
            o.location = loc


# ------------------------------------------------------------------ survivors
S_COLL = 'Survivors'
S_RIG = 'SurvivorRig'
# Jacket colours mirror PLAYER_COLORS in public/js/shared.js; the client re-tints Tint* with
# the colour the server assigned, so these are for looking at the models in Blender.
S_TINT = [0x4fc3f7, 0xffb74d, 0xaed581, 0xf06292]
S_SKIN = [0xe0b48a, 0x8d5a3b, 0xc98f62, 0xf0c9a4]
S_HAIR = [0x4a3120, 0x1c1714, 0x7a2e1a, 0xe8d36a]
S_COMMON = {
    'Jeans': 0x2f3b52, 'Boot': 0x1d1a17, 'Gear': 0x2b2d30, 'Pack': 0x6b5435, 'Gun': 0x17181a,
    'Face': 0x1a1210,
}


class SurvivorBuilder(Builder):
    def __init__(self, index):
        super().__init__(str(index))
        self.index = index
        self.name = 'Survivor_%d' % index

    def mat(self, name):
        i = self.index
        if name == 'Tint':
            m = _material('Tint_%d' % i, S_TINT[i])
        elif name == 'Skin':
            m = _material('Flesh_%d' % i, S_SKIN[i])
        elif name == 'Hair':
            m = _material('Hair_%d' % i, S_HAIR[i])
        else:
            m = _material('S_' + name, S_COMMON[name])
        if m not in self.mats:
            self.mats.append(m)
        return self.mats.index(m)


def _build_survivor(i, coll, rig):
    b = SurvivorBuilder(i)
    tw, sh = 0.46, 1.12
    front = 0.135

    # ---- pelvis, jacket, belt, pack with straps
    b.box('root', 'Jeans', (0, 0, 1.0), (0.42, 0.25, 0.2))
    b.box('spine', 'Tint', (0, 0, 1.29), (tw, 0.27, 0.42), top=(sh, 1.0))
    b.box('root', 'Gear', (0, 0, 1.09), (0.45, 0.28, 0.05))
    b.box('spine', 'Pack', (0, -0.2, 1.3), (0.34, 0.15, 0.36))
    b.box('spine', 'Gear', (0, -0.2, 1.5), (0.36, 0.13, 0.08))
    for sx in (1, -1):
        b.box('spine', 'Gear', (sx * 0.15, 0.004, 1.3), (0.05, 0.285, 0.42), top=(1.0, 1.0))

    # ---- arms: jacket sleeves, bare forearms; the right hand carries the gun.
    # In the rest pose the arm hangs down, so the gun points at the floor; raising the arm
    # forward in the clips swings the barrel out in front.
    for sx, s in ((1, '.R'), (-1, '.L')):
        x = sx * (tw * sh / 2 + 0.075)
        b.box('upperarm' + s, 'Tint', (x, 0, 1.37), (0.16, 0.18, 0.18))
        b.box('upperarm' + s, 'Tint', (x, 0, 1.19), (0.145, 0.165, 0.18))
        b.box('forearm' + s, 'Skin', (x, 0, 0.95), (0.13, 0.15, 0.3))
        b.box('forearm' + s, 'Gear' if i in (1, 3) else 'Skin', (x, 0.005, 0.74), (0.14, 0.16, 0.13))
        if sx == 1:
            b.box('forearm' + s, 'Gun', (x, 0.07, 0.6), (0.055, 0.1, 0.3))
            b.box('forearm' + s, 'Gun', (x, 0.0, 0.7), (0.05, 0.1, 0.1))

    # ---- legs
    for sx, s in ((1, '.R'), (-1, '.L')):
        x = sx * 0.12
        b.box('thigh' + s, 'Jeans', (x, 0, 0.725), (0.19, 0.21, 0.45))
        b.box('shin' + s, 'Jeans', (x, 0, 0.34), (0.165, 0.185, 0.34))
        b.box('shin' + s, 'Boot', (x, 0.035, 0.09), (0.19, 0.3, 0.18))

    # ---- head
    b.box('head', 'Skin', (0, 0, 1.53), (0.16, 0.16, 0.1))
    b.box('head', 'Skin', (0, 0, 1.75), (0.36, 0.36, 0.34))
    face = 0.18
    if i != 3:
        for sx in (1, -1):
            b.box('head', 'Face', (sx * 0.085, face + 0.004, 1.77), (0.06, 0.012, 0.065))
    b.box('head', 'Face', (0, face + 0.004, 1.655), (0.12, 0.012, 0.022))

    if i == 0:    # baseball cap
        b.box('head', 'Tint', (0, 0, 1.94), (0.38, 0.38, 0.09))
        b.box('head', 'Tint', (0, 0.25, 1.905), (0.32, 0.16, 0.03))
        b.box('head', 'Hair', (0, -0.185, 1.8), (0.37, 0.02, 0.2))
    elif i == 1:  # beanie and beard
        b.box('head', 'Tint', (0, 0, 1.93), (0.385, 0.385, 0.11))
        b.box('head', 'Tint', (0, 0, 2.0), (0.26, 0.26, 0.05))
        b.box('head', 'Hair', (0, face - 0.005, 1.635), (0.3, 0.05, 0.1))
    elif i == 2:  # headband and long hair
        b.box('head', 'Hair', (0, -0.01, 1.945), (0.385, 0.385, 0.07))
        b.box('head', 'Hair', (0, -0.2, 1.71), (0.34, 0.07, 0.42))
        b.box('head', 'Tint', (0, 0, 1.875), (0.378, 0.378, 0.05))
    else:         # mohawk and goggles
        b.box('head', 'Hair', (0, -0.01, 1.97), (0.08, 0.34, 0.12))
        b.box('head', 'Gear', (0, 0, 1.775), (0.378, 0.378, 0.06))
        for sx in (1, -1):
            b.box('head', 'Tint', (sx * 0.085, face + 0.012, 1.775), (0.11, 0.02, 0.08))
    return b.finish(coll, rig)


def _animate_survivor(rig):
    bpy.context.scene.render.fps = FPS
    rig.animation_data_create()
    clip = lambda name, keys: _clip(rig, name, keys, prefix='S_')

    # Two-handed aim: gun arm straight out, the other hand brought across to steady it.
    aim = {
        'upperarm.R': (86, 0, 16), 'forearm.R': (0, 0, 0),
        'upperarm.L': (66, 0, -30), 'forearm.L': (20, 0, -22),
    }
    stand = dict(aim, **{
        'spine': (-4, 0, 0), 'thigh.R': (-8, 0, 0), 'shin.R': (-4, 0, 0),
        'thigh.L': (10, 0, 0), 'shin.L': (-10, 0, 0),
    })
    breathe = dict(stand, **{'spine': (-6, 0, 0), 'head': (2, 0, 0), 'upperarm.R': (84, 0, 16), 'upperarm.L': (64, 0, -30)})
    clip('Idle', [(1, stand, (0, 0, -0.01)), (25, breathe, (0, 0, -0.02)), (49, stand, (0, 0, -0.01))])

    contact = dict(aim, **{
        'spine': (-12, 0, 8), 'head': (4, 0, -6),
        'thigh.R': (44, 0, 0), 'shin.R': (-14, 0, 0),
        'thigh.L': (-34, 0, 0), 'shin.L': (-42, 0, 0),
    })
    passing = dict(aim, **{
        'spine': (-10, 0, 0), 'head': (2, 0, 0),
        'thigh.R': (6, 0, 0), 'shin.R': (-8, 0, 0),
        'thigh.L': (30, 0, 0), 'shin.L': (-88, 0, 0),
    })
    contact2, passing2 = _mirror(contact), _mirror(passing)
    for k in aim:  # the gun stays in the right hand on both strides
        contact2[k] = aim[k]
        passing2[k] = aim[k]
    clip('Run', [
        (1, contact, (0, 0, -0.05)), (5, passing, (0, 0, 0.02)),
        (9, contact2, (0, 0, -0.05)), (13, passing2, (0, 0, 0.02)),
        (17, contact, (0, 0, -0.05)),
    ])

    buckle = {
        'root': (30, 0, 0), 'spine': (-20, 0, 0), 'head': (10, 0, 0),
        'upperarm.R': (40, -20, 0), 'forearm.R': (30, 0, 0),
        'upperarm.L': (30, 24, 0), 'forearm.L': (30, 0, 0),
        'thigh.R': (50, 0, 0), 'shin.R': (-80, 0, 0), 'thigh.L': (40, 0, 0), 'shin.L': (-70, 0, 0),
    }
    # Flat on their back, head lifted, one knee up: clearly hurt, clearly not dead.
    down = {
        'root': (84, 0, 0), 'spine': (-14, 0, 0), 'head': (-22, 0, 10),
        'upperarm.R': (8, -58, 0), 'forearm.R': (0, -20, 0),
        'upperarm.L': (40, 30, 0), 'forearm.L': (70, 0, 0),
        'thigh.R': (6, -10, 0), 'shin.R': (-6, 0, 0), 'thigh.L': (52, 8, 0), 'shin.L': (-96, 0, 0),
    }
    clip('Down', [
        (1, stand, (0, 0, -0.01)), (5, buckle, (0, -0.1, -0.35)),
        (11, down, (0, -0.25, -0.82)), (13, down, (0, -0.25, -0.82)),
    ])

    for pb in rig.pose.bones:
        pb.rotation_quaternion = (1, 0, 0, 0)
        pb.location = (0, 0, 0)


def build_survivors(spread=0.0):
    """Rebuild the four survivors (one per player colour)."""
    coll = _clear(S_RIG, 'Survivor_', 'S_', S_COLL)
    rig = _build_rig(coll, S_RIG)
    objs = [_build_survivor(i, coll, rig) for i in range(4)]
    _animate_survivor(rig)
    return _finish_build(rig, objs, spread)


def export_survivors(path):
    export(path, S_RIG, ['Survivor_%d' % i for i in range(4)])
