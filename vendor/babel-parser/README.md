# Babel parser

@babel/parser 7.28.5 from the public npm tarball. MIT license in LICENSE.
The published standalone lib/index.js is used as an ES module. Remove the
CommonJS prologue before function _objectWithoutPropertiesLoose, replace the
trailing exports and source map comment with export { parse }, and add the
attribution on line one. No dependencies, project configuration or project
modules are loaded at runtime.

Upstream https://github.com/babel/babel/tree/v7.28.5/packages/babel-parser

npm dist.integrity `sha512-KKBU1VGYR7ORr3At5HAtUQ+TV3SzRCXmA/8OdDZiLDBIZxVyzXuztPjfLd3BV1PRAQGCMWWSHYhL0F8d5uHBDQ==`.
