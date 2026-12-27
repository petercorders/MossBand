const email = /[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@(?:[A-Z0-9](?:[A-Z0-9-]*[A-Z0-9])?\.)+[A-Z]{2,63}(?![A-Z0-9_+@-]|\.[A-Z0-9_-])/ig;

export function emailMatches(content) {
  return content.matchAll(email);
}

export function emailAddresses(content) {
  return Array.from(emailMatches(content), ([address]) => address);
}
