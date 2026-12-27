// Three r186 puts small instance matrices in a uniform buffer named with the
// node's global ID. Otherwise identical meshes then generate different GLSL or
// WGSL, and each incurs a driver compile (WebGL link, WebGPU shader module and
// pipeline). Use Three's existing attribute path instead: four vec4 attributes
// have the same shader layout at every instance count.
export function useInstanceAttributes(backend) {
  const create = backend.createNodeBuilder.bind(backend);
  backend.createNodeBuilder = (object, renderer) => {
    const builder = create(object, renderer);
    if (object?.isInstancedMesh && !object.isSkinnedMesh) builder.getUniformBufferLimit = () => 0;
    return builder;
  };
}
