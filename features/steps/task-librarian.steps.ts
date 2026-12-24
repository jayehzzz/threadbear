import { Then, When } from '@cucumber/cucumber';
import { okValue } from '../support/driver.ts';
import type { ThreadbearWorld } from '../support/world.ts';

When("I press Escape in the librarian's box", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'escape' });
});

When("the librarian's box has been quiet for a minute", async function (this: ThreadbearWorld) {
  await this.app.do({ cmd: 'project', passLibrarianQuietTime: true });
});

Then("the librarian's box says {string}", async function (this: ThreadbearWorld, words: string) {
  await this.until(`the librarian saying "${words}"`, async () => okValue(await this.app.do({ cmd: 'project', librarianSaid: true })) === words);
});

Then('the task {string} is in the list {string}', async function (this: ThreadbearWorld, title: string, list: string) {
  await this.until(`"${title}" in ${list}`, async () => {
    const response = await this.app.do({ cmd: 'mock', method: 'taskByTitle', params: { title } });
    return (JSON.parse(okValue(response)) as { task?: { list?: string } }).task?.list === list;
  });
});
