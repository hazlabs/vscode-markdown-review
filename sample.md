# Project Overview

This is a sample document for testing the review preview.

## Getting Started

Install the dependencies and run the build. The build produces artifacts
in the `out` folder.

- Step one: clone the repository
- Step two: run `npm install`
- Step three: press F5 to launch

## Architecture

The system consists of three layers. The presentation layer talks to the
service layer, which then talks to the data layer. Each layer is
independently testable.

```js
function greet(name) {
  return "Hello, " + name;
}
```

> Note: this design is subject to change as requirements evolve.

## FAQ

**Q: Does it work offline?**
A: Yes, everything runs locally.
