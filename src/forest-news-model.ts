import * as T from "three";
import { newsBoard } from "./commons";
import { batchStatic, forestFloor } from "./forest";

export function buildNewsBoard() {
  const group = new T.Group();
  // The position is baked into each batch before they rotate with the rest of the clearing.
  const timber = new T.Group();
  const notices = new T.Group();
  const box = new T.BoxGeometry(1, 1, 1);
  const cut = (parent: T.Group, color: number, dims: [number, number, number], x: number, y: number, z: number, angle = 0) => {
    const mesh = new T.Mesh(box, new T.MeshStandardMaterial({ color, roughness: 0.94 }));
    mesh.position.set(newsBoard.x + x, forestFloor + y, newsBoard.z + z);
    mesh.scale.set(...dims);
    mesh.rotation.z = angle;
    // The timber and paper already carry their own color. Keep each as one draw, with no moving shadows.
    mesh.receiveShadow = true;
    parent.add(mesh);
  };
  for (const x of [-0.65, 0.65]) {
    cut(timber, 0x765134, [0.16, 1.59, 0.19], x, 0.78, 0);
    cut(timber, 0x8e6545, [0.23, 0.095, 0.23], x, 0.055, 0);
  }
  for (const [index, color] of [0xb0804a, 0x9d6c42, 0xa67847].entries()) {
    cut(timber, color, [newsBoard.width, 0.27, 0.11], 0, 0.79 + index * 0.27, 0.075);
  }
  cut(timber, 0x846041, [1.58, 0.09, 0.27], 0, 0.66, 0.07);
  cut(timber, 0x5f4933, [0.94, 0.105, 0.36], -0.44, 1.52, 0.045, 0.21);
  cut(timber, 0x6d5238, [0.94, 0.105, 0.36], 0.44, 1.52, 0.045, -0.21);
  cut(timber, 0x5d5840, [0.16, 0.09, 0.41], 0, 1.63, 0.045);
  for (const [x, y, angle, color] of [[-0.37, 1.04, 0.10, 0xf4dda3], [0.23, 1.06, -0.13, 0xffedc4], [0.34, 0.87, 0.07, 0xd8bb82]]) {
    cut(notices, 0x8d663f, [0.42, 0.33, 0.018], x + 0.018, y - 0.016, 0.14, angle);
    cut(notices, color, [0.42, 0.33, 0.018], x, y, 0.16, angle);
    cut(notices, 0x815e3e, [0.043, 0.04, 0.044], x, y + 0.122, 0.17);
    for (const line of [0.025, -0.053]) {
      cut(notices, 0xab9469, [0.20, 0.014, 0.01], x + 0.018, y + line, 0.172, angle);
    }
  }
  const wood = batchStatic(timber).group;
  const paper = batchStatic(notices).group;
  paper.visible = false;
  group.add(wood, paper);
  return { group, wood, paper };
}
