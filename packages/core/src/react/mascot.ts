import * as T from 'three';
export type Mood =
  | 'idle'
  | 'listen'
  | 'work'
  | 'read'
  | 'error'
  | 'answer'
  | 'surprise';

function build() {
  const root = new T.Group(),
    face = new T.Group(),
    book = new T.Group(),
    glasses = new T.Group();
  root.add(face, book);
  face.add(glasses);
  const cream = 0xf9f4ef,
    ink = 0x183725,
    green = 0x285327;
  const sphere = new T.SphereGeometry(1, 24, 18);
  const mats = new Map<number, T.MeshStandardMaterial>();
  function part(
    parent: T.Group,
    geometry: T.BufferGeometry,
    color: number,
    x: number,
    y: number,
    z: number,
  ) {
    if (!mats.has(color))
      mats.set(
        color,
        new T.MeshStandardMaterial({
          color,
          roughness: 0.68,
          side: T.DoubleSide,
        }),
      );
    const mesh = new T.Mesh(geometry, mats.get(color)!);
    mesh.position.set(x, y, z);
    parent.add(mesh);
    return mesh;
  }
  function oval(
    g: T.Group,
    c: number,
    x: number,
    y: number,
    z: number,
    w: number,
    h: number,
    r: number,
  ) {
    const m = part(g, sphere, c, x, y, z);
    m.scale.set(w, h, r);
    return m;
  }
  const shape = new T.SphereGeometry(1, 40, 30),
    v = shape.attributes.position!;
  for (let i = 0; i < v.count; i++) {
    const y = v.getY(i);
    v.setXYZ(
      i,
      v.getX(i) * (0.707 - 0.045 * y),
      Math.max(-0.97, y) * 0.65,
      v.getZ(i) * (0.64 - 0.06 * y),
    );
  }
  shape.computeVertexNormals();
  part(face, shape, cream, 0, -0.13, 0);
  const leaf = new T.Group();
  face.add(leaf);
  leaf.position.set(-0.34, 0.4, 0.09);
  const blade = new T.PlaneGeometry(1, 1, 24, 10),
    a = blade.attributes.position!;
  for (let i = 0; i < a.count; i++) {
    const t = a.getX(i) + 0.5,
      u = a.getY(i) * 2,
      k = Math.sin(Math.PI * t);
    a.setXYZ(
      i,
      t * 1.12,
      0.27 * Math.sin(t * 2.28) +
        0.075 * k * (1 - u * u) +
        0.245 * u * Math.sqrt(k),
      0.27 * u * k + 0.13,
    );
  }
  blade.computeVertexNormals();
  part(leaf, blade, green, 0, 0, 0);
  const vein = Array.from({ length: 17 }, (_, i) => {
    const t = i / 16;
    return new T.Vector3(
      t * 1.12,
      0.27 * Math.sin(t * 2.28) + 0.075 * Math.sin(Math.PI * t) + 0.006,
      0.145,
    );
  });
  part(
    leaf,
    new T.TubeGeometry(new T.CatmullRomCurve3(vein), 16, 0.011, 6, false),
    0x719445,
    0,
    0,
    0,
  );
  oval(leaf, cream, 1.12, 0.15, 0.12, 0.068, 0.107, 0.06);
  const eyes: T.Group[] = [],
    hands: T.Mesh[] = [];
  for (const side of [-1, 1]) {
    const eye = new T.Group();
    face.add(eye);
    eyes.push(eye);
    oval(eye, ink, 0, 0, 0, 0.054, 0.087, 0.038);
    oval(eye, 0xffffff, -0.013, 0.036, 0.031, 0.014, 0.017, 0.009);
    oval(face, 0xf3d7ce, side * 0.37, -0.12, 0.54, 0.066, 0.032, 0.022);
    hands.push(
      oval(face, cream, side * 0.646, -0.29, 0.215, 0.145, 0.17, 0.16),
    );
    part(
      glasses,
      new T.TorusGeometry(0.153, 0.021, 8, 32),
      0x354439,
      side * 0.204,
      0,
      0,
    );
    const half = new T.Group();
    book.add(half);
    half.rotation.z = side * 0.22;
    half.rotation.y = side * 0.32;
    part(
      half,
      new T.BoxGeometry(0.5, 0.34, 0.075),
      0xffedc2,
      side * 0.25,
      0.025,
      0,
    );
    part(
      half,
      new T.BoxGeometry(0.515, 0.333, 0.04),
      0x1d6452,
      side * 0.255,
      0,
      0.048,
    );
    part(
      half,
      new T.BoxGeometry(0.38, 0.015, 0.01),
      0xe9ca80,
      side * 0.25,
      0.113,
      0.071,
    );
  }
  oval(glasses, 0x354439, 0, 0.018, 0, 0.065, 0.018, 0.02);
  const mouth = oval(face, ink, 0, -0.12, 0.646, 0.043, 0.01, 0.01);
  const smile = part(
    face,
    new T.TubeGeometry(
      new T.CatmullRomCurve3([
        new T.Vector3(-0.063, 0.025, 0),
        new T.Vector3(0, -0.011, 0.004),
        new T.Vector3(0.063, 0.025, 0),
      ]),
      10,
      0.014,
      6,
      false,
    ),
    ink,
    0,
    -0.109,
    0.648,
  );
  return { root, face, leaf, book, eyes, hands, mouth, smile, glasses };
}
export function animate(
  canvas: HTMLCanvasElement,
  mood: () => Mood,
  onReady: () => void,
) {
  const renderer = new T.WebGLRenderer({
    canvas,
    antialias: true,
    alpha: true,
    powerPreference: 'low-power',
  });
  renderer.setSize(160, 160, false);
  const scene = new T.Scene(),
    camera = new T.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  camera.position.set(0, 0.04, 4);
  const m = build();
  const light = new T.DirectionalLight(0xfffdfc, 1.25);
  light.position.set(-3, 5, 4);
  scene.add(new T.HemisphereLight(0xfffefa, 0xe4dbd6, 2.08), light, m.root);
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let visible = true,
    frame = 0,
    timer = 0,
    mode: Mood = 'idle',
    since = performance.now(),
    read = 0,
    ready = false,
    glance = 0,
    blinkAt = performance.now() + 3400;
  function reaction(age: number) {
    const pop =
      mode === 'surprise' && !reduced.matches
        ? Math.sin(Math.min(1, age / 0.5) * Math.PI)
        : 0;
    const nod =
      mode === 'answer' && !reduced.matches
        ? Math.sin(Math.min(1, age / 0.8) * Math.PI * 2)
        : 0;
    return { pop, nod };
  }
  function draw(now: number) {
    const next = mood();
    if (next !== mode) {
      mode = next;
      since = now;
    }
    const age = (now - since) / 1000;
    const phase = (now - blinkAt) / 1000;
    const small =
      !reduced.matches && phase >= 0 && phase < 1.15
        ? Math.sin((phase * Math.PI) / 1.15) ** 2
        : 0;
    const t = small * glance;
    if (phase > 1.15) {
      blinkAt = now + 3300 + Math.random() * 4400;
      glance = Math.random() > 0.5 ? 1 : -1;
    }
    const study = mode === 'read' || mode === 'work';
    read = reduced.matches
      ? Number(study)
      : read + (Number(study) - read) * 0.19;
    const { pop, nod } = reaction(age);
    const turn = mode === 'read' ? -0.3 : mode === 'listen' ? 0.16 : 0.07 * t;
    m.root.position.y = 0.012 * small + pop * 0.088 + 0.06 * read;
    m.face.rotation.set(
      0.14 * read + 0.12 * nod + 0.02 * small,
      turn,
      mode === 'error' ? 0.145 : mode === 'listen' ? -0.095 : 0.02 * t,
    );
    m.face.scale.y = 1 + 0.012 * small + pop * 0.045;
    m.leaf.rotation.z = 0.035 * t + pop * 0.09;
    const blink = reduced.matches
      ? 1
      : 1 - 0.94 * Math.exp(-(((phase - 0.26) / 0.064) ** 2));
    m.eyes.forEach((eye, i) => {
      const s = i ? 1 : -1;
      const x =
        0.199 * s +
        (study
          ? 0.035 * Math.sin(t * 4)
          : 0.05 * Math.tanh(4 * Math.sin(t * 1.13)));
      eye.position.set(x, -0.014 - read * 0.04, 0.615 - 0.29 * x * x);
      eye.scale.y = (1 + 0.49 * pop) * blink;
      const hand = m.hands[i]!;
      hand.position.set(
        s * (0.59 - read * 0.12),
        -0.26 - 0.165 * read,
        0.36 + 0.52 * read,
      );
    });
    m.smile.visible = pop < 0.18;
    m.mouth.visible = !m.smile.visible;
    m.mouth.scale.y = 0.012 + pop * 0.042;
    m.glasses.position.set(0, -0.018 + 0.28 * (1 - read), 0.69);
    m.glasses.scale.setScalar(read);
    m.book.position.set(0, -0.533 - 0.38 * (1 - read), 0.835);
    m.book.scale.setScalar(read);
    m.book.rotation.z = 0.026 * Math.sin(t * 3);
    renderer.render(scene, camera);
    if (!ready) {
      ready = true;
      onReady();
    }
  }
  function tick(now: number) {
    if (!visible || document.hidden) return;
    draw(now);
    if (reduced.matches) return;
    if (now - since < 850 || now >= blinkAt)
      frame = requestAnimationFrame(tick);
    else
      timer = window.setTimeout(() => {
        frame = requestAnimationFrame(tick);
      }, blinkAt - now);
  }
  function resume() {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    tick(performance.now());
  }
  canvas.addEventListener('rimi-state', resume);
  const observer = new IntersectionObserver((entries) => {
    visible = !!entries[0]?.isIntersecting;
    resume();
  });
  observer.observe(canvas);
  document.addEventListener('visibilitychange', resume);
  reduced.addEventListener('change', resume);
  resume();
  return () => {
    clearTimeout(timer);
    canvas.removeEventListener('rimi-state', resume);
    cancelAnimationFrame(frame);
    observer.disconnect();
    document.removeEventListener('visibilitychange', resume);
    reduced.removeEventListener('change', resume);
    scene.traverse((o) => {
      if (o instanceof T.Mesh) {
        o.geometry.dispose();
        o.material.dispose();
      }
    });
    renderer.dispose();
  };
}
