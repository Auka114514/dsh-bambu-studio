import fs from 'node:fs';
import { makeZip } from './zip.js';

export const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

export function sampleProjectSettings(overrides = {}) {
  return {
    printer_settings_id: 'Bambu Lab P1S 0.4 nozzle',
    printer_model: 'Bambu Lab P1S',
    printer_variant: '0.4',
    nozzle_diameter: ['0.4'],
    print_settings_id: '0.16mm High Quality @BBL X1C',
    filament_settings_id: ['Bambu PLA Basic @BBL P1S 0.4 nozzle', 'Bambu PETG Basic @BBL P1S 0.4 nozzle'],
    filament_type: ['PLA', 'PETG'],
    filament_vendor: ['Bambu Lab', 'Bambu Lab'],
    filament_colour: ['#00AE42', '#F72323'],
    layer_height: '0.16',
    initial_layer_print_height: '0.2',
    curr_bed_type: 'Cool Plate',
    ...overrides,
  };
}

export function sampleSliceInfo() {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<config>',
    '  <header><header_item key="X-BBL-Client-Version" value="02.09.02.65"/></header>',
    '  <plate>',
    '    <metadata key="index" value="1"/>',
    '    <metadata key="prediction" value="1200"/>',
    '    <metadata key="weight" value="5"/>',
    '    <metadata key="outside" value="false"/>',
    '    <metadata key="support_used" value="true"/>',
    '    <object identify_id="10" name="cube &amp; lid.stl" skipped="false"/>',
    '    <object identify_id="11" name="skipped.stl" skipped="true"/>',
    '    <filament id="1" type="PLA" color="#00AE42" used_m="1.50" used_g="4.50" used_for_object="true" used_for_support="false"/>',
    '    <filament id="2" type="PLA" color="#FFFFFF" used_m="0.25" used_g="0.50" used_for_object="true" used_for_support="true"/>',
    '  </plate>',
    '  <plate>',
    '    <metadata key="index" value="2"/>',
    '    <metadata key="prediction" value="600"/>',
    '    <metadata key="weight" value="2.5"/>',
    '    <object identify_id="20" name="tag.stl" skipped="false"/>',
    '    <filament id="1" type="PETG" color="#F72323" used_m="0.80" used_g="2.50" used_for_object="true" used_for_support="false"/>',
    '  </plate>',
    '  <warning><msg>Thin walls detected</msg></warning>',
    '</config>',
  ].join('\n');
}

export function sample3mf({ sliced = true, settings = sampleProjectSettings() } = {}) {
  const files = new Map();
  files.set('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>');
  files.set('3D/3dmodel.model', '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"/>');
  files.set('3D/Objects/object_1.model', '<model/>');
  files.set('Metadata/project_settings.config', JSON.stringify(settings));
  files.set('Metadata/model_settings.config', [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<config>',
    '  <object id="1"><metadata key="name" value="cube"/></object>',
    '  <object id="2"><metadata key="name" value="lid"/></object>',
    '</config>',
  ].join('\n'));
  files.set('Metadata/plate_1.png', TINY_PNG);
  files.set('Metadata/plate_2.png', TINY_PNG);
  if (sliced) {
    files.set('Metadata/slice_info.config', sampleSliceInfo());
    files.set('Metadata/plate_1.gcode', '; gcode\nG28\n');
    files.set('Metadata/plate_2.gcode', '; gcode\nG28\n');
  }
  return makeZip(files);
}

export function write3mf(filePath, options = {}) {
  fs.writeFileSync(filePath, sample3mf(options));
  return filePath;
}
