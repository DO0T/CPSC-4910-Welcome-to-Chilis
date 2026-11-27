import { test, expect } from '@playwright/test';

test('Enter Username', async ({ page }) => {
  await page.goto('http://localhost:5173/');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Log in' }).click();
  await page.getByLabel('Email').pressSequentially('test@example.com');
  await expect(page.getByLabel('Email')).toHaveValue('test@example.com');
});

test('Enter Password', async ({ page }) => {
  await page.goto('http://localhost:5173/');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Log in' }).click();
  await page.getByLabel('Password').pressSequentially('password');
  await expect(page.getByLabel('Password')).toHaveValue('password');
});

test('Show-Hide password', async ({ page }) => {
  await page.goto('http://localhost:5173/');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Log in' }).click();
  const password = page.getByLabel('Password');
  await password.pressSequentially('password');
  await expect(password).toHaveAttribute('type', 'password');
  await page.getByRole('button', {name: /show password/i}).click();
  await expect(password).toHaveAttribute('type', 'text');
  await page.getByRole('button', {name: /hide password/i}).click();
  await expect(password).toHaveAttribute('type', 'password');
});

test('Go to home', async ({ page }) => {
  await page.goto('http://localhost:5173/');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Log in' }).click();
  await expect(page).toHaveURL('http://localhost:5173/login');
  await page.getByRole('link',{name: 'Back to home'}).click();
  await expect(page).toHaveURL('http://localhost:5173');
});

test('Go to Signup', async ({ page }) => {
  await page.goto('http://localhost:5173/');
  await page.getByRole('link', { name: 'Get Started' }).click();
  await expect(page).toHaveURL('http://localhost:5173/signup');
});
test('Go to Signup from login', async ({ page }) => {
  await page.goto('http://localhost:5173/');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'Log in' }).click();
  await expect(page).toHaveURL('http://localhost:5173/login');
  await page.getByRole('link',{name: 'Sign up'}).click();
  await expect(page).toHaveURL('http://localhost:5173/signup');
});

test('Go to About', async ({ page }) => {
  await page.goto('http://localhost:5173/');
  await page.getByRole('navigation', { name: 'Main navigation' }).getByRole('link', { name: 'About' }).click();
  await expect(page).toHaveURL('http://localhost:5173/about');
});